import { withSystem } from "@/lib/db";

/**
 * Postgres-backed rate governor.
 *
 * Meta's ads API limits are scoped to the *app*, shared across every customer
 * on it — so one agency running a backfill can starve everyone else. An
 * in-process token bucket cannot see that: each serverless invocation gets its
 * own memory and they all cheerfully spend the same quota. The counter has to
 * live somewhere shared, and we already have Postgres.
 *
 * Two buckets are checked on every call: the app-wide ceiling and the
 * per-ad-account ceiling. Both must have room or the call waits.
 */

const WINDOW_MS = 60_000;

export class RateLimited extends Error {
  constructor(
    readonly bucket: string,
    readonly retryAfterMs: number,
  ) {
    super(`rate limited on bucket ${bucket}; retry in ${retryAfterMs}ms`);
    this.name = "RateLimited";
  }
}

function limits() {
  return {
    app: Number(process.env.META_APP_CALLS_PER_MIN ?? 200),
    account: Number(process.env.META_ACCOUNT_CALLS_PER_MIN ?? 25),
  };
}

function windowStart(now = Date.now()): Date {
  return new Date(Math.floor(now / WINDOW_MS) * WINDOW_MS);
}

/**
 * Reserve one call against both buckets. Throws RateLimited if either is full,
 * with the time until the current window rolls over.
 */
export async function reserve(actId: string): Promise<void> {
  const { app, account } = limits();
  const start = windowStart();

  await withSystem(async (client) => {
    // Single statement so the two increments are atomic together: reserving the
    // app bucket and then failing on the account bucket would leak app quota.
    const { rows } = await client.query<{ bucket_key: string; calls: number }>(
      `insert into api_budget (bucket_key, window_start, calls)
         values ('app', $1, 1), ($2, $1, 1)
       on conflict (bucket_key, window_start)
         do update set calls = api_budget.calls + 1
       returning bucket_key, calls`,
      [start, actId],
    );

    const over = rows.find(
      (r) => r.calls > (r.bucket_key === "app" ? app : account),
    );

    if (over) {
      // Roll back our own increments so a rejected call doesn't consume quota.
      await client.query(
        `update api_budget set calls = greatest(calls - 1, 0)
          where window_start = $1 and bucket_key in ('app', $2)`,
        [start, actId],
      );
      throw new RateLimited(over.bucket_key, start.getTime() + WINDOW_MS - Date.now());
    }
  });
}

/** Reserve, waiting out full windows rather than failing. Bounded by `maxWaitMs`. */
export async function reserveOrWait(actId: string, maxWaitMs = 120_000): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    try {
      await reserve(actId);
      return;
    } catch (err) {
      if (!(err instanceof RateLimited)) throw err;
      const wait = Math.min(err.retryAfterMs + 250, deadline - Date.now());
      if (wait <= 0) throw err;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

/** Housekeeping: drop windows older than an hour. Call from the nightly cron. */
export async function pruneBudget(): Promise<void> {
  await withSystem((client) =>
    client.query("delete from api_budget where window_start < now() - interval '1 hour'"),
  );
}
