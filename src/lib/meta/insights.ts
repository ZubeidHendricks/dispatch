import { MetaClient } from "./client";

/**
 * Insights via async report jobs.
 *
 * Naive pagination over /insights is what burns the app's shared quota: a
 * 90-day ad-level pull for one account can be hundreds of calls. An async job
 * is 1 call to start, a handful to poll, and 1-2 to read — and Meta computes it
 * on their side. Always prefer this for anything wider than a couple of days.
 */

export type Level = "campaign" | "adset" | "ad";

const FIELDS = [
  "date_start",
  "campaign_id",
  "adset_id",
  "ad_id",
  "spend",
  "impressions",
  "clicks",
  "reach",
  "actions",
  "action_values",
].join(",");

export interface InsightRow {
  date: string;
  entityId: string;
  spend: number;
  impressions: number;
  clicks: number;
  reach: number;
  conversions: number;
  conversionValue: number;
}

interface RawRow {
  date_start: string;
  campaign_id?: string;
  adset_id?: string;
  ad_id?: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  reach?: string;
  actions?: Array<{ action_type: string; value: string }>;
  action_values?: Array<{ action_type: string; value: string }>;
}

/** Which action_type counts as "a conversion" is per-brand. Phase 1 assumes purchase. */
const CONVERSION_ACTION = "purchase";

export async function fetchInsights(
  client: MetaClient,
  actId: string,
  level: Level,
  since: string,
  until: string,
): Promise<InsightRow[]> {
  const start = await client.post<{ report_run_id: string }>(`${actId}/insights`, {
    level,
    fields: FIELDS,
    time_increment: 1,
    time_range: JSON.stringify({ since, until }),
    action_attribution_windows: JSON.stringify(["7d_click", "1d_view"]),
  });

  await waitForReport(client, start.report_run_id);

  const rows: RawRow[] = [];
  let after: string | undefined;
  do {
    const page = await client.get<{
      data: RawRow[];
      paging?: { cursors?: { after?: string }; next?: string };
    }>(`${start.report_run_id}/insights`, {
      limit: 500,
      ...(after ? { after } : {}),
    });
    rows.push(...page.data);
    after = page.paging?.next ? page.paging.cursors?.after : undefined;
  } while (after);

  return rows.map((r) => normalize(r, level));
}

async function waitForReport(client: MetaClient, runId: string): Promise<void> {
  // Exponential-ish backoff. Meta's own guidance is to poll gently; a tight
  // loop here is a rate-limit self-own on a job that is going to take a while.
  const delays = [1_000, 2_000, 3_000, 5_000, 8_000, 13_000, 21_000, 34_000, 55_000];

  for (const delay of delays) {
    const status = await client.get<{
      async_status: string;
      async_percent_completion: number;
    }>(runId);

    if (status.async_status === "Job Completed") return;
    if (status.async_status === "Job Failed" || status.async_status === "Job Skipped") {
      throw new Error(`Insights job ${runId} ended as: ${status.async_status}`);
    }
    await new Promise((r) => setTimeout(r, delay));
  }

  throw new Error(`Insights job ${runId} did not complete within the polling budget`);
}

function normalize(raw: RawRow, level: Level): InsightRow {
  const entityId =
    level === "campaign" ? raw.campaign_id : level === "adset" ? raw.adset_id : raw.ad_id;

  const conversions = sumAction(raw.actions, CONVERSION_ACTION);
  const conversionValue = sumAction(raw.action_values, CONVERSION_ACTION);

  return {
    date: raw.date_start,
    entityId: entityId ?? "",
    spend: num(raw.spend),
    impressions: num(raw.impressions),
    clicks: num(raw.clicks),
    reach: num(raw.reach),
    conversions,
    conversionValue,
  };
}

function sumAction(
  list: Array<{ action_type: string; value: string }> | undefined,
  type: string,
): number {
  if (!list) return 0;
  return list
    .filter((a) => a.action_type === type || a.action_type === `offsite_conversion.fb_pixel_${type}`)
    .reduce((total, a) => total + num(a.value), 0);
}

function num(value: string | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}
