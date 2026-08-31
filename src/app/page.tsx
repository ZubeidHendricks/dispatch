import Link from "next/link";
import { SignedIn, SignedOut } from "@clerk/nextjs";
import { requireOrgId, UnauthorizedError } from "@/lib/auth";
import { withOrg } from "@/lib/db";

export const dynamic = "force-dynamic";

interface AccountRow {
  id: string;
  name: string | null;
  meta_act_id: string;
  status: string;
  last_sync_at: Date | null;
  needs_reconnect: boolean;
}

interface MemoRow {
  id: string;
  brand_name: string;
  period_start: string;
  period_end: string;
  status: string;
  findings: number;
}

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; connected?: string }>;
}) {
  const params = await searchParams;

  let orgId: string;
  try {
    orgId = await requireOrgId();
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      return (
        <>
          <h1>Dispatch</h1>
          <p className="sub">Weekly decision memos for every ad account you run.</p>
          <SignedOut>
            <p className="empty">Sign in to continue.</p>
          </SignedOut>
          <SignedIn>
            <p className="empty">{err.message}</p>
          </SignedIn>
        </>
      );
    }
    throw err;
  }

  const { accounts, memos } = await withOrg(orgId, async (sql) => ({
    accounts: await sql.query<AccountRow>(
      `select a.id, a.name, a.meta_act_id, a.status, a.last_sync_at, c.needs_reconnect
         from ad_accounts a
         left join meta_credentials c on c.ad_account_id = a.id
        order by a.created_at`,
    ),
    memos: await sql.query<MemoRow>(
      `select m.id, b.name as brand_name, m.period_start, m.period_end, m.status,
              (select count(*) from memo_findings f where f.memo_id = m.id) as findings
         from memos m join brands b on b.id = m.brand_id
        order by m.period_end desc, m.created_at desc
        limit 20`,
    ),
  }));

  return (
    <>
      {params.error ? <div className="banner">{params.error}</div> : null}
      {params.connected ? <div className="banner ok">Ad accounts connected.</div> : null}

      <h1>Accounts</h1>
      <p className="sub">
        Read-only. Dispatch never changes budgets or pauses anything.
      </p>

      {accounts.length === 0 ? (
        <p className="empty">No ad accounts connected yet.</p>
      ) : (
        accounts.map((a) => (
          <div className="card" key={a.id}>
            <div className="card-head">
              <strong>{a.name ?? "(unnamed)"}</strong>
              {a.needs_reconnect ? (
                <span className="chip bad">Reconnect needed</span>
              ) : a.status === "active" ? (
                <span className="chip ok">Active</span>
              ) : (
                <span className="chip warn">{a.status}</span>
              )}
            </div>
            <div className="meta">
              <code>{a.meta_act_id}</code> ·{" "}
              {a.last_sync_at
                ? `synced ${new Date(a.last_sync_at).toISOString().slice(0, 16).replace("T", " ")}`
                : "never synced"}
            </div>
          </div>
        ))
      )}

      <p style={{ marginTop: "1.25rem" }}>
        <a className="btn" href="/api/meta/connect">
          Connect a Meta ad account
        </a>
      </p>

      <h2>Memos</h2>
      {memos.length === 0 ? (
        <p className="empty">No memos yet. They generate weekly once an account has synced.</p>
      ) : (
        memos.map((m) => (
          <div className="card" key={m.id}>
            <div className="card-head">
              <strong>
                <Link href={`/memos/${m.id}`}>{m.brand_name}</Link>
              </strong>
              {m.status === "ready" ? (
                <span className="chip ok">{m.findings} findings</span>
              ) : m.status === "failed" ? (
                <span className="chip bad">Failed</span>
              ) : (
                <span className="chip warn">Pending</span>
              )}
            </div>
            <div className="meta">
              {String(m.period_start).slice(0, 10)} to {String(m.period_end).slice(0, 10)}
            </div>
          </div>
        ))
      )}
    </>
  );
}
