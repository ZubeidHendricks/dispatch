import { withOrg, withSystem } from "@/lib/db";
import { open } from "@/lib/crypto";
import { MetaClient, MetaApiError } from "@/lib/meta/client";
import { fetchInsights, type Level } from "@/lib/meta/insights";

/**
 * Nightly sync for one ad account.
 *
 * Written as discrete, individually retryable steps so this can be wrapped in a
 * Vercel Workflow (WDK) run without restructuring — a 40-brand agency's nightly
 * sync *will* partially fail, and re-running the whole account because one level
 * timed out wastes shared app quota we don't have to spare.
 *
 * NOTE: the WDK wrapper is deliberately not written here. Wrap each `step*`
 * function as a workflow step against the current WDK API rather than trusting
 * a guessed signature.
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

export async function syncAccount(adAccountId: string): Promise<SyncResult> {
  const account = await loadAccount(adAccountId);
  const runId = await startRun(account.orgId, adAccountId);

  const client = new MetaClient(account.accessToken, account.metaActId);
  let rows = 0;

  try {
    const { since, until } = window();

    await stepEntities(client, account, LEVELS);
    for (const level of LEVELS) {
      rows += await stepInsights(client, account, level, since, until);
    }

    await finishRun(runId, "ok", client.calls, rows);
    await touchSynced(adAccountId);
    return { adAccountId, calls: client.calls, rowsUpserted: rows, status: "ok" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    // A dead token isn't a transient failure — retrying it all night just burns
    // quota. Flag it so the UI can ask for a reconnect and the cron skips it.
    if (err instanceof MetaApiError && err.needsReconnect) {
      await markNeedsReconnect(adAccountId, message);
    }

    await finishRun(runId, "failed", client.calls, rows, message);
    return { adAccountId, calls: client.calls, rowsUpserted: rows, status: "failed", error: message };
  }
}

// ------------------------------------------------------------------- steps --

async function stepEntities(
  client: MetaClient,
  account: Account,
  levels: Level[],
): Promise<void> {
  for (const level of levels) {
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
  }
}

async function stepInsights(
  client: MetaClient,
  account: Account,
  level: Level,
  since: string,
  until: string,
): Promise<number> {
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

  return rows.length;
}

// ------------------------------------------------------------------ support --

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
    if (!row) throw new Error(`Ad account ${adAccountId} not found or not connected`);
    if (row.needs_reconnect) throw new Error(`Ad account ${adAccountId} needs reconnect`);

    return {
      id: row.id,
      orgId: row.org_id,
      metaActId: row.meta_act_id,
      currency: row.currency,
      accessToken: open({ ciphertext: row.ciphertext, iv: row.iv, authTag: row.auth_tag }),
    };
  });
}

function window(): { since: string; until: string } {
  const until = new Date();
  const since = new Date(until.getTime() - LOOKBACK_DAYS * 86_400_000);
  return { since: iso(since), until: iso(until) };
}

function iso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

async function startRun(orgId: string, adAccountId: string): Promise<string> {
  return withSystem(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `insert into sync_runs (org_id, ad_account_id) values ($1, $2) returning id`,
      [orgId, adAccountId],
    );
    return rows[0]!.id;
  });
}

async function finishRun(
  runId: string,
  status: "ok" | "failed",
  calls: number,
  rows: number,
  error?: string,
): Promise<void> {
  await withSystem((client) =>
    client.query(
      `update sync_runs set status = $2, api_calls = $3, rows_upserted = $4,
              error = $5, finished_at = now()
        where id = $1`,
      [runId, status, calls, rows, error ?? null],
    ),
  );
}

async function touchSynced(adAccountId: string): Promise<void> {
  await withSystem((client) =>
    client.query(`update ad_accounts set last_sync_at = now() where id = $1`, [adAccountId]),
  );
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
