import { withOrg, withSystem } from "@/lib/db";
import { generateMemo } from "@/lib/agent/memo";

/**
 * Weekly memo run for one brand.
 *
 * Reads only from our own tables — it never calls Meta. That separation is the
 * point: a Meta outage delays data freshness but never blocks a memo, and the
 * memo run can be retried as often as we like without touching shared quota.
 */

export interface MemoRunResult {
  memoId: string;
  status: "ready" | "failed";
  findings: number;
  dropped: number;
  error?: string;
}

export async function runWeeklyMemo(
  brandId: string,
  periodStart: string,
  periodEnd: string,
): Promise<MemoRunResult> {
  const brand = await loadBrand(brandId);

  const memoId = await withOrg(brand.orgId, async (sql) => {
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

  try {
    if (!brand.adAccountId) {
      throw new Error("Brand has no connected ad account");
    }

    const result = await generateMemo(
      {
        orgId: brand.orgId,
        adAccountId: brand.adAccountId,
        periodStart,
        periodEnd,
      },
      brand.name,
    );

    await withOrg(brand.orgId, async (sql) => {
      await sql.query(
        `update memos set status = 'ready', content_md = $2, effort = 'high',
                input_tokens = $3, output_tokens = $4
          where id = $1`,
        [memoId, result.markdown, result.inputTokens, result.outputTokens],
      );
      await sql.query(`delete from memo_findings where memo_id = $1`, [memoId]);

      for (const f of result.findings) {
        await sql.query(
          `insert into memo_findings
             (memo_id, org_id, kind, severity, headline, entity_ref, evidence, citation)
           values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            memoId, brand.orgId, f.kind, f.severity, f.headline,
            f.entity_ref, JSON.stringify({}), JSON.stringify(f.citation),
          ],
        );
      }
    });

    return {
      memoId,
      status: "ready",
      findings: result.findings.length,
      dropped: result.dropped,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await withOrg(brand.orgId, (sql) =>
      sql.query(`update memos set status = 'failed', error = $2 where id = $1`, [memoId, message]),
    );
    return { memoId, status: "failed", findings: 0, dropped: 0, error: message };
  }
}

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
    if (!row) throw new Error(`Brand ${brandId} not found`);
    return { orgId: row.org_id, name: row.name, adAccountId: row.ad_account_id };
  });
}

/** Monday-anchored previous full week, in the account's reporting convention. */
export function lastFullWeek(now = new Date()): { start: string; end: string } {
  const end = new Date(now);
  end.setUTCDate(end.getUTCDate() - ((end.getUTCDay() + 6) % 7) - 1); // last Sunday
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 6);
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}
