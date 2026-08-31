import Link from "next/link";
import { notFound } from "next/navigation";
import { requireOrgId, UnauthorizedError } from "@/lib/auth";
import { withOrg } from "@/lib/db";

export const dynamic = "force-dynamic";

interface Memo {
  id: string;
  brand_name: string;
  period_start: string;
  period_end: string;
  status: string;
  content_md: string | null;
  error: string | null;
  model: string | null;
}

interface FindingRow {
  kind: string;
  severity: number;
  headline: string;
  entity_ref: string;
  citation: { level: string; entity_id: string; metric: string; window: string; value: string };
}

const SEVERITY_CHIP: Record<number, string> = { 1: "ok", 2: "warn", 3: "bad" };

export default async function MemoPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  let orgId: string;
  try {
    orgId = await requireOrgId();
  } catch (err) {
    if (err instanceof UnauthorizedError) return <p className="empty">{err.message}</p>;
    throw err;
  }

  // RLS scopes this to the caller's org, so a memo id from another tenant
  // simply doesn't exist here rather than leaking its existence.
  const { memo, findings } = await withOrg(orgId, async (sql) => ({
    memo: await sql.one<Memo>(
      `select m.id, b.name as brand_name, m.period_start, m.period_end,
              m.status, m.content_md, m.error, m.model
         from memos m join brands b on b.id = m.brand_id
        where m.id = $1`,
      [id],
    ),
    findings: await sql.query<FindingRow>(
      `select kind, severity, headline, entity_ref, citation
         from memo_findings where memo_id = $1
        order by severity desc`,
      [id],
    ),
  }));

  if (!memo) notFound();

  return (
    <>
      <p className="meta">
        <Link href="/">← All memos</Link>
      </p>
      <h1>{memo.brand_name}</h1>
      <p className="sub">
        {String(memo.period_start).slice(0, 10)} to {String(memo.period_end).slice(0, 10)}
        {memo.model ? ` · ${memo.model}` : null}
      </p>

      {memo.status === "failed" ? (
        <div className="banner">Generation failed: {memo.error ?? "unknown error"}</div>
      ) : null}

      {findings.length > 0 ? (
        <>
          <h2>Findings</h2>
          {findings.map((f, i) => (
            <div className="card" key={i}>
              <div className="card-head">
                <strong>{f.headline}</strong>
                <span className={`chip ${SEVERITY_CHIP[f.severity] ?? "warn"}`}>{f.kind}</span>
              </div>
              <div className="meta">
                {f.entity_ref} · {f.citation?.metric} {f.citation?.value} · {f.citation?.window}
              </div>
            </div>
          ))}
        </>
      ) : null}

      <h2>Memo</h2>
      {memo.content_md ? (
        // Rendered as preformatted text for now. A markdown renderer is the
        // obvious next step — this is honest rather than half-parsed.
        <div className="memo">{memo.content_md}</div>
      ) : (
        <p className="empty">Not generated yet.</p>
      )}
    </>
  );
}
