import { FatalError } from "workflow";
import { withOrg, withSystem } from "@/lib/db";
import { generateMemo } from "@/lib/agent/memo";
import type { Finding } from "@/lib/agent/schema";

/**
 * Weekly memo run for one brand.
 *
 * Reads only from our own tables — it never calls Meta. That separation is the
 * point: a Meta outage delays data freshness but never blocks a memo, and this
 * workflow can be retried freely without touching shared quota.
 *
 * The whole agent loop is a single step. It could be decomposed further, but
 * the tool-runner loop is self-contained and a full re-run costs roughly $0.40
 * and a few minutes — cheaper than the complexity of resuming inside it. The
 * step boundary that actually earns its place is between *generating* the memo
 * and *persisting* it, so a database blip doesn't throw away a finished memo.
 */

export interface MemoRunResult {
  memoId: string;
  status: "ready" | "failed";
  findings: number;
  dropped: number;
  error?: string;
}

export async function weeklyMemoWorkflow(
  brandId: string,
  periodStart: string,
  periodEnd: string,
): Promise<MemoRunResult> {
  "use workflow";

  const memoId = await createMemoRecord(brandId, periodStart, periodEnd);

  try {
    const generated = await generateMemoStep(brandId, periodStart, periodEnd);
    await persistMemo(memoId, generated);
    return {
      memoId,
      status: "ready",
      findings: generated.findings.length,
      dropped: generated.dropped,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await failMemo(memoId, message);
    return { memoId, status: "failed", findings: 0, dropped: 0, error: message };
  }
}

// -------------------------------------------------------------------- steps --

async function createMemoRecord(
  brandId: string,
  periodStart: string,
  periodEnd: string,
): Promise<string> {
  "use step";
  const brand = await loadBrand(brandId);

  return withOrg(brand.orgId, async (sql) => {
    const row = await sql.one<{ id: string }>(
      `insert into memos (org_id, brand_id, period_start, period_end, status, model)
         values ($1, $2, $3, $4, 'pending', 'claude-opus-5')
       on conflict (brand_id, period_start, period_end)
         do update set status = 'pending', error = null
       returning id`,
      [brand.orgId, brandId, periodStart, periodEnd],
    );
    return row!.id;
  });
}

interface GeneratedMemo {
  orgId: string;
  markdown: string;
  findings: Finding[];
  dropped: number;
  inputTokens: number;
  outputTokens: number;
}

async function generateMemoStep(
  brandId: string,
  periodStart: string,
  periodEnd: string,
): Promise<GeneratedMemo> {
  "use step";
  const brand = await loadBrand(brandId);

  // No connected account is a configuration problem, not a transient one.
  // Retrying it for an hour helps nobody.
  if (!brand.adAccountId) {
    throw new FatalError(`Brand ${brandId} has no connected ad account`);
  }

  const result = await generateMemo(
    { orgId: brand.orgId, adAccountId: brand.adAccountId, periodStart, periodEnd },
    brand.name,
  );

  return { orgId: brand.orgId, ...result };
}

async function persistMemo(memoId: string, generated: GeneratedMemo): Promise<void> {
  "use step";
  await withOrg(generated.orgId, async (sql) => {
    await sql.query(
      `update memos set status = 'ready', content_md = $2, effort = 'high',
              input_tokens = $3, output_tokens = $4
        where id = $1`,
      [memoId, generated.markdown, generated.inputTokens, generated.outputTokens],
    );

    // Rewrite rather than append: this step may be retried after a partial
    // insert, and a memo showing each finding twice is worse than no memo.
    await sql.query(`delete from memo_findings where memo_id = $1`, [memoId]);

    for (const f of generated.findings) {
      await sql.query(
        `insert into memo_findings
           (memo_id, org_id, kind, severity, headline, entity_ref, evidence, citation)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          memoId, generated.orgId, f.kind, f.severity, f.headline,
          f.entity_ref, JSON.stringify({}), JSON.stringify(f.citation),
        ],
      );
    }
  });
}

async function failMemo(memoId: string, message: string): Promise<void> {
  "use step";
  await withSystem((client) =>
    client.query(`update memos set status = 'failed', error = $2 where id = $1`, [
      memoId,
      message,
    ]),
  );
}

// ------------------------------------------------------------------ support --

interface Brand {
  orgId: string;
  name: string;
  adAccountId: string | null;
}

async function loadBrand(brandId: string): Promise<Brand> {
  return withSystem(async (client) => {
    const { rows } = await client.query<{
      org_id: string;
      name: string;
      ad_account_id: string | null;
    }>(
      `select b.org_id, b.name, a.id as ad_account_id
         from brands b
         left join ad_accounts a on a.brand_id = b.id and a.status = 'active'
        where b.id = $1
        order by a.created_at
        limit 1`,
      [brandId],
    );
    const row = rows[0];
    if (!row) throw new FatalError(`Brand ${brandId} not found`);
    return { orgId: row.org_id, name: row.name, adAccountId: row.ad_account_id };
  });
}

/**
 * Monday-anchored previous full week. Call this from the cron route, not from
 * workflow context — it reads the clock, which is non-deterministic on replay.
 */
export function lastFullWeek(now = new Date()): { start: string; end: string } {
  const end = new Date(now);
  end.setUTCDate(end.getUTCDate() - ((end.getUTCDay() + 6) % 7) - 1); // last Sunday
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 6);
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}
