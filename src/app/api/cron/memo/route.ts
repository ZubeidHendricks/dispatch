import { start } from "workflow/api";
import { NextResponse } from "next/server";
import { withSystem } from "@/lib/db";
import { weeklyMemoWorkflow, lastFullWeek } from "@/workflows/generate-memo";

/**
 * Weekly fan-out: one memo run per brand with a connected account.
 *
 * The reporting window is resolved here, in normal request context, and passed
 * in as an argument. Reading the clock inside a workflow is non-deterministic:
 * on replay it would silently produce a different window than the one the
 * earlier steps reported on.
 */
export async function POST(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { start: periodStart, end: periodEnd } = lastFullWeek();

  const brands = await withSystem(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `select distinct b.id
         from brands b
         join ad_accounts a on a.brand_id = b.id and a.status = 'active'`,
    );
    return rows.map((r) => r.id);
  });

  const runs: string[] = [];
  for (const id of brands) {
    const run = await start(weeklyMemoWorkflow, [id, periodStart, periodEnd]);
    runs.push(run.runId);
  }

  return NextResponse.json({
    window: `${periodStart}/${periodEnd}`,
    brands: brands.length,
    runs,
  });
}

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return request.headers.get("authorization") === `Bearer ${secret}`;
}
