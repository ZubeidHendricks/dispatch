import { requireOrgId, UnauthorizedError } from "@/lib/auth";
import { withOrg } from "@/lib/db";
import type { DiscoveredAccount } from "@/lib/meta/oauth";

export const dynamic = "force-dynamic";

/**
 * Account picker. Reads only the discovered list from the pending row —
 * never the sealed token, which stays in the database until the link step.
 */
export default async function Connect({
  searchParams,
}: {
  searchParams: Promise<{ pending?: string }>;
}) {
  const { pending } = await searchParams;

  let orgId: string;
  try {
    orgId = await requireOrgId();
  } catch (err) {
    if (err instanceof UnauthorizedError) return <p className="empty">{err.message}</p>;
    throw err;
  }

  if (!pending) return <p className="empty">No pending connection.</p>;

  const row = await withOrg(orgId, (sql) =>
    sql.one<{ discovered: DiscoveredAccount[] }>(
      `select discovered from pending_connections where id = $1 and expires_at > now()`,
      [pending],
    ),
  );

  if (!row) {
    return (
      <>
        <h1>Connection expired</h1>
        <p className="sub">These links are short-lived. Start again.</p>
        <a className="btn" href="/api/meta/connect">
          Connect a Meta ad account
        </a>
      </>
    );
  }

  return (
    <>
      <h1>Choose accounts</h1>
      <p className="sub">
        Each account becomes a brand with its own weekly memo. You can add more later.
      </p>

      <form method="post" action="/api/meta/link">
        <input type="hidden" name="pending" value={pending} />
        {row.discovered.map((a) => (
          <div className="card" key={a.metaActId}>
            <label className="pick">
              <input type="checkbox" name="account" value={a.metaActId} defaultChecked />
              <span>
                <strong>{a.name}</strong>
                <br />
                <span className="meta">
                  <code>{a.metaActId}</code> · {a.currency} · {a.timezoneName}
                </span>
              </span>
            </label>
          </div>
        ))}
        <p style={{ marginTop: "1.25rem" }}>
          <button className="btn" type="submit">
            Connect selected
          </button>
        </p>
      </form>
    </>
  );
}
