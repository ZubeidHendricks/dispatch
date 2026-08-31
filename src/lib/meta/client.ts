import { reserveOrWait } from "./governor";

const API_VERSION = process.env.META_API_VERSION ?? "v21.0";
const BASE = "https://graph.facebook.com";

export class MetaApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | undefined,
    readonly subcode: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = "MetaApiError";
  }

  /** Token is dead or revoked — the account needs a human to reconnect. */
  get needsReconnect(): boolean {
    return this.code === 190 || this.status === 401;
  }

  /** Meta's own throttling, distinct from ours. Back off hard. */
  get isThrottle(): boolean {
    return this.code === 4 || this.code === 17 || this.code === 32 || this.code === 613;
  }
}

export interface UsageSnapshot {
  /** Percent of the app-level ads quota Meta says we've used, if reported. */
  appUtilPct?: number;
  /** Percent of the per-account quota, if reported. */
  accountUtilPct?: number;
}

export interface MetaCall {
  usage: UsageSnapshot;
  calls: number;
}

/**
 * Thin Graph API wrapper: governor first, then fetch, then classify.
 *
 * Every response carries Meta's own usage headers. We parse them not to enforce
 * anything (our governor does that) but to learn what the real ceilings are —
 * the documented numbers are tiered and change with account spend, so observed
 * utilisation is the only honest signal for tuning META_*_CALLS_PER_MIN.
 */
export class MetaClient {
  calls = 0;
  lastUsage: UsageSnapshot = {};

  constructor(
    private readonly accessToken: string,
    private readonly actId: string,
  ) {}

  async get<T>(path: string, params: Record<string, string | number> = {}): Promise<T> {
    return this.request<T>("GET", path, params);
  }

  async post<T>(path: string, params: Record<string, string | number> = {}): Promise<T> {
    return this.request<T>("POST", path, params);
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    params: Record<string, string | number>,
  ): Promise<T> {
    await reserveOrWait(this.actId);

    const url = new URL(`${BASE}/${API_VERSION}/${path.replace(/^\//, "")}`);
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (method === "GET") url.searchParams.set(k, String(v));
      else body.set(k, String(v));
    }

    const res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${this.accessToken}`,
        ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      },
      body: method === "POST" ? body : undefined,
    });

    this.calls += 1;
    this.lastUsage = parseUsage(res.headers);

    const json = (await res.json().catch(() => ({}))) as {
      error?: { message?: string; code?: number; error_subcode?: number };
    };

    if (!res.ok || json.error) {
      throw new MetaApiError(
        res.status,
        json.error?.code,
        json.error?.error_subcode,
        json.error?.message ?? `Meta API ${res.status} on ${path}`,
      );
    }

    return json as T;
  }
}

function parseUsage(headers: Headers): UsageSnapshot {
  const snapshot: UsageSnapshot = {};

  // Shape: {"act_123":[{"call_count":12,"total_cputime":3,"total_time":5}]}
  const bucRaw = headers.get("x-business-use-case-usage");
  if (bucRaw) {
    try {
      const parsed = JSON.parse(bucRaw) as Record<
        string,
        Array<{ call_count?: number; total_time?: number; total_cputime?: number }>
      >;
      const entry = Object.values(parsed)[0]?.[0];
      if (entry) {
        snapshot.accountUtilPct = Math.max(
          entry.call_count ?? 0,
          entry.total_time ?? 0,
          entry.total_cputime ?? 0,
        );
      }
    } catch {
      /* header shape changed — not worth failing a request over */
    }
  }

  const appRaw = headers.get("x-app-usage");
  if (appRaw) {
    try {
      const parsed = JSON.parse(appRaw) as {
        call_count?: number;
        total_time?: number;
        total_cputime?: number;
      };
      snapshot.appUtilPct = Math.max(
        parsed.call_count ?? 0,
        parsed.total_time ?? 0,
        parsed.total_cputime ?? 0,
      );
    } catch {
      /* as above */
    }
  }

  return snapshot;
}
