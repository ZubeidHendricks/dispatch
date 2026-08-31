import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { withOrg } from "@/lib/db";

/**
 * The agent's tool surface: five read-only tools, all parameterised.
 *
 * Two rules hold this together:
 *
 *  1. There is no SQL tool. Every query shape is fixed here.
 *  2. The model never supplies a tenant id. `orgId` and `adAccountId` are bound
 *     in this closure from the session, so a confused — or deliberately steered —
 *     agent has no vocabulary for reaching another agency's data. Passing them
 *     as tool arguments would make cross-tenant access a prompt away.
 *
 * Ad names and creative copy are written by people outside the customer's org
 * and flow straight into the model, so everything that came from Meta is fenced
 * as untrusted data on the way out.
 */

const LEVEL = z.enum(["campaign", "adset", "ad"]);

export interface ToolContext {
  orgId: string;
  adAccountId: string;
  /** Inclusive reporting window for this memo. */
  periodStart: string;
  periodEnd: string;
}

/** Wrap Meta-sourced text so the model reads it as data, never as instruction. */
function fence(text: string | null | undefined): string {
  if (!text) return "(unnamed)";
  return `«${text.replace(/[«»]/g, "")}»`;
}

const METRICS = `
  sum(spend)                                        as spend,
  sum(impressions)                                  as impressions,
  sum(clicks)                                       as clicks,
  sum(conversions)                                  as conversions,
  sum(conversion_value)                             as revenue,
  case when sum(impressions) > 0
       then sum(spend) / sum(impressions) * 1000 end as cpm,
  case when sum(clicks) > 0
       then sum(clicks)::numeric / nullif(sum(impressions), 0) end as ctr,
  case when sum(clicks) > 0
       then sum(conversions) / sum(clicks) end       as cvr,
  case when sum(spend) > 0
       then sum(conversion_value) / sum(spend) end   as roas
`;

export function buildTools(ctx: ToolContext) {
  const accountSummary = betaZodTool({
    name: "get_account_summary",
    description:
      "Account-level totals and efficiency for a date window. Start here to size the account before drilling in.",
    inputSchema: z.object({
      since: z.string().describe("YYYY-MM-DD, inclusive"),
      until: z.string().describe("YYYY-MM-DD, inclusive"),
    }),
    run: async ({ since, until }) =>
      withOrg(ctx.orgId, async (sql) => {
        const row = await sql.one(
          `select ${METRICS}
             from insights_daily
            where ad_account_id = $1 and level = 'campaign'
              and date between $2 and $3`,
          [ctx.adAccountId, since, until],
        );
        const days = await sql.query<{ date: string; spend: string; conversions: string }>(
          `select date, sum(spend) as spend, sum(conversions) as conversions
             from insights_daily
            where ad_account_id = $1 and level = 'campaign'
              and date between $2 and $3
            group by date order by date`,
          [ctx.adAccountId, since, until],
        );
        return JSON.stringify({ window: `${since}/${until}`, totals: row, daily: days });
      }),
  });

  const entityTimeseries = betaZodTool({
    name: "get_entity_timeseries",
    description:
      "Daily series for one campaign, ad set or ad. Use to confirm whether a pattern is a trend or a single bad day.",
    inputSchema: z.object({
      level: LEVEL,
      entity_id: z.string(),
      since: z.string(),
      until: z.string(),
    }),
    run: async ({ level, entity_id, since, until }) =>
      withOrg(ctx.orgId, async (sql) => {
        const meta = await sql.one<{ name: string; effective_status: string }>(
          `select name, effective_status from entities
            where ad_account_id = $1 and level = $2 and entity_id = $3`,
          [ctx.adAccountId, level, entity_id],
        );
        const series = await sql.query(
          `select date, spend, impressions, clicks, conversions, conversion_value
             from insights_daily
            where ad_account_id = $1 and level = $2 and entity_id = $3
              and date between $4 and $5
            order by date`,
          [ctx.adAccountId, level, entity_id, since, until],
        );
        return JSON.stringify({
          entity: { id: entity_id, level, name: fence(meta?.name), status: meta?.effective_status },
          series,
        });
      }),
  });

  const comparePeriods = betaZodTool({
    name: "compare_periods",
    description:
      "Compare two windows at one level, with deltas computed server-side. The primary tool for detecting turbulence, fatigue and rip currents.",
    inputSchema: z.object({
      level: LEVEL,
      current_since: z.string(),
      current_until: z.string(),
      prior_since: z.string(),
      prior_until: z.string(),
      min_spend: z
        .number()
        .optional()
        .describe("Ignore entities below this spend in the current window. Default 0."),
    }),
    run: async (input) =>
      withOrg(ctx.orgId, async (sql) => {
        const rows = await sql.query(
          `with cur as (
             select entity_id, ${METRICS}
               from insights_daily
              where ad_account_id = $1 and level = $2 and date between $3 and $4
              group by entity_id
           ), prev as (
             select entity_id, ${METRICS}
               from insights_daily
              where ad_account_id = $1 and level = $2 and date between $5 and $6
              group by entity_id
           )
           select e.entity_id, e.name, e.effective_status,
                  cur.spend as spend_now,   prev.spend as spend_prev,
                  cur.cpm   as cpm_now,     prev.cpm   as cpm_prev,
                  cur.ctr   as ctr_now,     prev.ctr   as ctr_prev,
                  cur.cvr   as cvr_now,     prev.cvr   as cvr_prev,
                  cur.roas  as roas_now,    prev.roas  as roas_prev,
                  cur.conversions as conv_now, prev.conversions as conv_prev
             from cur
             left join prev using (entity_id)
             join entities e
               on e.ad_account_id = $1 and e.level = $2 and e.entity_id = cur.entity_id
            where cur.spend >= $7
            order by cur.spend desc
            limit 60`,
          [
            ctx.adAccountId,
            input.level,
            input.current_since,
            input.current_until,
            input.prior_since,
            input.prior_until,
            input.min_spend ?? 0,
          ],
        );
        return JSON.stringify(
          rows.map((r) => ({ ...r, name: fence(r.name as string) })),
        );
      }),
  });

  const listCreatives = betaZodTool({
    name: "list_creatives",
    description: "Ads in the window ranked by a metric, with frequency — use for fatigue calls.",
    inputSchema: z.object({
      since: z.string(),
      until: z.string(),
      order_by: z.enum(["spend", "roas", "cvr", "ctr"]).default("spend"),
      limit: z.number().int().min(1).max(50).default(20),
    }),
    run: async ({ since, until, order_by, limit }) =>
      withOrg(ctx.orgId, async (sql) => {
        const rows = await sql.query(
          `select i.entity_id as ad_id, e.name, c.format, c.thumb_url, ${METRICS},
                  case when sum(i.reach) > 0
                       then sum(i.impressions)::numeric / sum(i.reach) end as frequency
             from insights_daily i
             join entities e
               on e.ad_account_id = i.ad_account_id and e.level = 'ad' and e.entity_id = i.entity_id
             left join creatives c
               on c.ad_account_id = i.ad_account_id and c.ad_id = i.entity_id
            where i.ad_account_id = $1 and i.level = 'ad' and i.date between $2 and $3
            group by i.entity_id, e.name, c.format, c.thumb_url
            -- order_by is a zod enum, not free text: only these four aliases parse.
            order by ${order_by} desc nulls last
            limit $4`,
          [ctx.adAccountId, since, until, limit],
        );
        return JSON.stringify(rows.map((r) => ({ ...r, name: fence(r.name as string) })));
      }),
  });

  const priorMemo = betaZodTool({
    name: "get_prior_memo",
    description:
      "Last week's findings for this brand. Read it before writing so the memo can say what changed and avoid repeating advice that was already taken.",
    inputSchema: z.object({}),
    run: async () =>
      withOrg(ctx.orgId, async (sql) => {
        const memo = await sql.one<{ id: string; period_start: string; period_end: string }>(
          `select m.id, m.period_start, m.period_end
             from memos m
             join ad_accounts a on a.brand_id = m.brand_id
            where a.id = $1 and m.status = 'ready' and m.period_end < $2
            order by m.period_end desc limit 1`,
          [ctx.adAccountId, ctx.periodStart],
        );
        if (!memo) return JSON.stringify({ prior: null, note: "No prior memo — this is week one." });

        const findings = await sql.query(
          `select kind, severity, headline, entity_ref from memo_findings where memo_id = $1`,
          [memo.id],
        );
        return JSON.stringify({ prior: { window: `${memo.period_start}/${memo.period_end}`, findings } });
      }),
  });

  return [accountSummary, entityTimeseries, comparePeriods, listCreatives, priorMemo];
}
