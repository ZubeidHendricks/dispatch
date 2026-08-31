import { FatalError, RetryableError } from "workflow";
import { withOrg, withSystem } from "@/lib/db";
import { open } from "@/lib/crypto";
import { MetaClient, MetaApiError } from "@/lib/meta/client";
import { fetchInsights, type Level } from "@/lib/meta/insights";

/**
 * Nightly sync for one ad account.
 *
 * Each level is its own step, so an ad-level timeout retries on its own instead
 * of re-running campaign and ad set pulls we already paid for — Meta's quota is
 * app-wide and shared across every customer, so wasted calls are expensive to
 * everyone, not just this account.
 *
 * Two constraints shape the decomposition:
 *
 *  1. Step arguments and return values are persisted into the durable run
 *     record. Decrypted access tokens therefore never cross a step boundary —
 *     each step loads and decrypts its own. The extra read is worth not writing
 *     live Meta credentials into workflow storage.
 *  2. MetaClient is a class instance and isn't serializable, so it can't be
 *     constructed once and passed around. Each step builds its own and returns
 *     a call count for the workflow to total.
 */

const LEVELS: Level[] = ["campaign", "adset", "ad"];

/** How far back to re-pull each night. Meta restates conversions for days. */
const LOOKBACK_DAYS = 7;

export interface SyncResult {
  adAccountId: string;
  calls: number;
  rowsUpserted: number;
  status: "ok" | "failed";
  error?: string;
}

export async function syncAccountWorkflow(adAccountId: string): Promise<SyncResult> {
  "use workflow";

  const { since, until } = await resolveWindow();
  const runId = await startRun(adAccountId);

  let calls = 0;
  let rows = 0;

  try {
    for (const level of LEVELS) {
      const entityResult = await syncEntities(adAccountId, level);
      calls += entityResult.calls;
    }

    for (const level of LEVELS) {
      const insightResult = await syncInsights(adAccountId, level, since, until);
      calls += insightResult.calls;
      rows += insightResult.rows;
    }

    await finishRun(runId, adAccountId, "ok", calls, rows);
    return { adAccountId, calls, rowsUpserted: rows, status: "ok" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishRun(runId, adAccountId, "failed", calls, rows, message);
    return { adAccountId, calls, rowsUpserted: rows, status: "failed", error: message };
  }
}

// -------------------------------------------------------------------- steps --

/**
 * Dates are resolved in a step, not inline in the workflow.
 * `new Date()` in workflow context is non-deterministic: on replay it would
 * produce a different window than the one the earlier steps actually pulled.
 */
async function resolveWindow(): Promise<{ since: string; until: string }> {
  "use step";
  const until = new Date();
  const since = new Date(until.getTime() - LOOKBACK_DAYS * 86_400_000);
  return { since: iso(since), until: iso(until) };
}

async function syncEntities(adAccountId: string, level: Level): Promise<{ calls: number }> {
  "use step";
  const account = await loadAccount(adAccountId);
  const client = new MetaClient(account.accessToken, account.metaActId);

  try {
    const edge = level === "adset" ? "adsets" : `${level}s`;
    const page = await client.get<{
      data: Array<{
        id: string;
        name: string;
        status?: string;
        effective_status?: string;
        objective?: string;
        campaign_id?: string;
        adset_id?: string;
        created_time?: string;
      }>;
    }>(`${account.metaActId}/${edge}`, {
      fields: "id,name,status,effective_status,objective,campaign_id,adset_id,created_time",
      limit: 500,
    });

    await withOrg(account.orgId, async (sql) => {
      for (const e of page.data) {
        await sql.query(
          `insert into entities
             (org_id, ad_account_id, level, entity_id, name, parent_id,
              status, effective_status, objective, created_time, updated_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
           on conflict (ad_account_id, level, entity_id) do update set
             name = excluded.name,
             parent_id = excluded.parent_id,
             status = excluded.status,
             effective_status = excluded.effective_status,
             objective = excluded.objective,
             updated_at = now()`,
          [
            account.orgId,
            account.id,
            level,
            e.id,
            e.name ?? "(unnamed)",
            level === "adset" ? e.campaign_id : level === "ad" ? e.adset_id : null,
            e.status ?? null,
            e.effective_status ?? null,
            e.objective ?? null,
            e.created_time ?? null,
          ],
        );
      }
    });

    return { calls: client.calls };
  } catch (err) {
    throw await classify(err, adAccountId);
  }
}

async function syncInsights(
  adAccountId: string,
  level: Level,
  since: string,
  until: string,
): Promise<{ calls: number; rows: number }> {
  "use step";
  const account = await loadAccount(adAccountId);
  const client = new MetaClient(account.accessToken, account.metaActId);

  try {
    const rows = await fetchInsights(client, account.metaActId, level, since, until);

    await withOrg(account.orgId, async (sql) => {
      for (const r of rows) {
        if (!r.entityId) continue;
        await sql.query(
          `insert into insights_daily
             (org_id, ad_account_id, level, entity_id, date, spend, impressions,
              clicks, reach, conversions, conversion_value, currency)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           on conflict (ad_account_id, level, entity_id, date) do update set
             spend = excluded.spend,
             impressions = excluded.impressions,
             clicks = excluded.clicks,
             reach = excluded.reach,
             conversions = excluded.conversions,
             conversion_value = excluded.conversion_value`,
          [
            account.orgId, account.id, level, r.entityId, r.date,
            r.spend, r.impressions, r.clicks, r.reach,
            r.conversions, r.conversionValue, account.currency,
          ],
        );
      }
    });

    return { calls: client.calls, rows: rows.length };
  } catch (err) {
    throw await classify(err, adAccountId);
  }
}

async function startRun(adAccountId: string): Promise<string> {
  "use step";
  return withSystem(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `insert into sync_runs (org_id, ad_account_id)
         select org_id, id from ad_accounts where id = $1
       returning id`,
      [adAccountId],
    );
    const row = rows[0];
    if (!row) throw new FatalError(`Ad account ${adAccountId} not found`);
    return row.id;
  });
}

async function finishRun(
  runId: string,
  adAccountId: string,
  status: "ok" | "failed",
  calls: number,
  rows: number,
  error?: string,
): Promise<void> {
  "use step";
  await withSystem(async (client) => {
    await client.query(
      `update sync_runs set status = $2, api_calls = $3, rows_upserted = $4,
              error = $5, finished_at = now()
        where id = $1`,
      [runId, status, calls, rows, error ?? null],
    );
    if (status === "ok") {
      await client.query(`update ad_accounts set last_sync_at = now() where id = $1`, [
        adAccountId,
      ]);
    }
  });
}

// ------------------------------------------------------------------ support --

/**
 * Map Meta's failure modes onto the retry policy.
 *
 * A revoked token is fatal: retrying it all night burns shared quota and will
 * never succeed until a human reconnects. Meta's own throttling is retryable,
 * but only after a real pause — an immediate retry makes the throttle worse.
 */
async function classify(err: unknown, adAccountId: string): Promise<Error> {
  if (err instanceof MetaApiError) {
    if (err.needsReconnect) {
      await markNeedsReconnect(adAccountId, err.message);
      return new FatalError(`Ad account ${adAccountId} needs reconnect: ${err.message}`);
    }
    if (err.isThrottle) {
      return new RetryableError(`Meta throttled: ${err.message}`, { retryAfter: "10m" });
    }
  }
  return err instanceof Error ? err : new Error(String(err));
}

interface Account {
  id: string;
  orgId: string;
  metaActId: string;
  currency: string | null;
  accessToken: string;
}

async function loadAccount(adAccountId: string): Promise<Account> {
  return withSystem(async (client) => {
    const { rows } = await client.query<{
      id: string; org_id: string; meta_act_id: string; currency: string | null;
      ciphertext: Buffer; iv: Buffer; auth_tag: Buffer; needs_reconnect: boolean;
    }>(
      `select a.id, a.org_id, a.meta_act_id, a.currency,
              c.ciphertext, c.iv, c.auth_tag, c.needs_reconnect
         from ad_accounts a join meta_credentials c on c.ad_account_id = a.id
        where a.id = $1`,
      [adAccountId],
    );

    const row = rows[0];
    if (!row) throw new FatalError(`Ad account ${adAccountId} not found or not connected`);
    if (row.needs_reconnect) throw new FatalError(`Ad account ${adAccountId} needs reconnect`);

    return {
      id: row.id,
      orgId: row.org_id,
      metaActId: row.meta_act_id,
      currency: row.currency,
      accessToken: open({ ciphertext: row.ciphertext, iv: row.iv, authTag: row.auth_tag }),
    };
  });
}

async function markNeedsReconnect(adAccountId: string, reason: string): Promise<void> {
  await withSystem(async (client) => {
    await client.query(
      `update meta_credentials set needs_reconnect = true where ad_account_id = $1`,
      [adAccountId],
    );
    await client.query(
      `update ad_accounts set status = 'error', disabled_reason = $2 where id = $1`,
      [adAccountId, reason],
    );
  });
}

function iso(d: Date): string {
  return d.toISOString().slice(0, 10);
}
