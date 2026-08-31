import { start } from "workflow/api";
import { NextResponse } from "next/server";
import { withSystem } from "@/lib/db";
import { syncAccountWorkflow } from "@/workflows/sync-account";
import { pruneBudget } from "@/lib/meta/governor";

/**
 * Nightly fan-out: one durable run per connected ad account.
 *
 * Accounts flagged `needs_reconnect` are skipped rather than retried. Their
 * token is dead until a human reconnects, and every call made against them
 * spends quota shared with every other customer on the app.
 */
export async function POST(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  await pruneBudget();

  const accounts = await withSystem(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `select a.id
         from ad_accounts a
         join meta_credentials c on c.ad_account_id = a.id
        where a.status = 'active' and c.needs_reconnect = false`,
    );
    return rows.map((r) => r.id);
  });

  const runs: string[] = [];
  for (const id of accounts) {
    const run = await start(syncAccountWorkflow, [id]);
    runs.push(run.runId);
  }

  return NextResponse.json({ accounts: accounts.length, runs });
}

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return request.headers.get("authorization") === `Bearer ${secret}`;
}
