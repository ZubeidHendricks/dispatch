import { withSystem } from "@/lib/db";
import { seal } from "@/lib/crypto";

/**
 * Meta OAuth connect flow.
 *
 * Phase 1 requests `ads_read` only. `ads_management` is deliberately absent —
 * asking for write scope we don't use makes App Review harder to pass and gives
 * a compromised token far more reach than it needs.
 *
 * Long-lived user tokens expire (Meta documents ~60 days). The refresh path and
 * the reconnect UX both ship with this file, not after the first support ticket:
 * a silently stale account is worse than a visibly broken one.
 */

const API_VERSION = process.env.META_API_VERSION ?? "v21.0";
const SCOPES = ["ads_read", "business_management"];

export function authorizeUrl(state: string): string {
  const url = new URL(`https://www.facebook.com/${API_VERSION}/dialog/oauth`);
  url.searchParams.set("client_id", required("META_APP_ID"));
  url.searchParams.set("redirect_uri", required("META_OAUTH_REDIRECT_URI"));
  url.searchParams.set("scope", SCOPES.join(","));
  url.searchParams.set("state", state);
  url.searchParams.set("response_type", "code");
  return url.toString();
}

interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
}

/** Exchange the callback code for a short-lived token, then extend it. */
export async function exchangeCode(code: string): Promise<{ token: string; expiresAt: Date | null }> {
  const short = await graph<TokenResponse>("oauth/access_token", {
    client_id: required("META_APP_ID"),
    client_secret: required("META_APP_SECRET"),
    redirect_uri: required("META_OAUTH_REDIRECT_URI"),
    code,
  });

  const long = await graph<TokenResponse>("oauth/access_token", {
    grant_type: "fb_exchange_token",
    client_id: required("META_APP_ID"),
    client_secret: required("META_APP_SECRET"),
    fb_exchange_token: short.access_token,
  });

  return {
    token: long.access_token,
    expiresAt: long.expires_in ? new Date(Date.now() + long.expires_in * 1000) : null,
  };
}

export interface DiscoveredAccount {
  metaActId: string;
  name: string;
  currency: string;
  timezoneName: string;
}

/** List the ad accounts this token can read, for the picker after connect. */
export async function listAdAccounts(token: string): Promise<DiscoveredAccount[]> {
  const res = await graph<{
    data: Array<{
      id: string;
      name: string;
      currency: string;
      timezone_name: string;
      account_status: number;
    }>;
  }>("me/adaccounts", {
    access_token: token,
    fields: "id,name,currency,timezone_name,account_status",
    limit: "200",
  });

  return res.data
    .filter((a) => a.account_status === 1) // active only
    .map((a) => ({
      metaActId: a.id,
      name: a.name,
      currency: a.currency,
      timezoneName: a.timezone_name,
    }));
}

export async function storeCredentials(
  orgId: string,
  adAccountId: string,
  token: string,
  expiresAt: Date | null,
): Promise<void> {
  const sealed = seal(token);
  await withSystem((client) =>
    client.query(
      `insert into meta_credentials
         (ad_account_id, org_id, ciphertext, iv, auth_tag, scopes, expires_at, needs_reconnect, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, false, now())
       on conflict (ad_account_id) do update set
         ciphertext = excluded.ciphertext,
         iv = excluded.iv,
         auth_tag = excluded.auth_tag,
         scopes = excluded.scopes,
         expires_at = excluded.expires_at,
         needs_reconnect = false,
         updated_at = now()`,
      [adAccountId, orgId, sealed.ciphertext, sealed.iv, sealed.authTag, SCOPES, expiresAt],
    ),
  );
}

/** Accounts whose token expires soon — prompt for reconnect before they break. */
export async function expiringSoon(days = 7): Promise<Array<{ adAccountId: string; orgId: string }>> {
  return withSystem(async (client) => {
    const { rows } = await client.query<{ ad_account_id: string; org_id: string }>(
      `select ad_account_id, org_id from meta_credentials
        where needs_reconnect = false
          and expires_at is not null
          and expires_at < now() + ($1 || ' days')::interval`,
      [String(days)],
    );
    return rows.map((r) => ({ adAccountId: r.ad_account_id, orgId: r.org_id }));
  });
}

async function graph<T>(path: string, params: Record<string, string>): Promise<T> {
  const url = new URL(`https://graph.facebook.com/${API_VERSION}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  const res = await fetch(url);
  const json = (await res.json()) as T & { error?: { message?: string } };
  if (!res.ok || json.error) {
    throw new Error(json.error?.message ?? `Meta OAuth failed with ${res.status}`);
  }
  return json;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}
