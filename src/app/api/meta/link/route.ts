import { NextResponse } from "next/server";
import { requireOrgId, UnauthorizedError } from "@/lib/auth";
import { withOrg } from "@/lib/db";
import type { DiscoveredAccount } from "@/lib/meta/oauth";

/**
 * Finalise a connection: create the brand and ad account rows, and copy the
 * pending token into `meta_credentials` per selected account.
 *
 * The pending row is consumed here — read once, then deleted — so a replayed
 * form post can't silently re-attach accounts after the user has removed them.
 */
export async function POST(request: Request) {
  let orgId: string;
  try {
    orgId = await requireOrgId();
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }

  const form = await request.formData();
  const pendingId = String(form.get("pending") ?? "");
  const selected = form.getAll("account").map(String);

  if (!pendingId) return bad(request, "Missing connection reference");
  if (selected.length === 0) return bad(request, "Select at least one ad account");

  try {
    await withOrg(orgId, async (sql) => {
      const pending = await sql.one<{
        ciphertext: Buffer; iv: Buffer; auth_tag: Buffer;
        token_expires_at: Date | null; discovered: DiscoveredAccount[];
      }>(
        `select ciphertext, iv, auth_tag, token_expires_at, discovered
           from pending_connections
          where id = $1 and expires_at > now()`,
        [pendingId],
      );

      if (!pending) {
        throw new Error("That connection expired — start the connect flow again");
      }

      const byId = new Map(pending.discovered.map((a) => [a.metaActId, a]));

      for (const actId of selected) {
        const account = byId.get(actId);
        // Only accounts Meta actually returned for this token are linkable.
        // Without this, a crafted form post could attach an arbitrary act_ id.
        if (!account) continue;

        const brand = await sql.one<{ id: string }>(
          `insert into brands (org_id, name) values ($1, $2)
           on conflict (org_id, name) do update set name = excluded.name
           returning id`,
          [orgId, account.name],
        );

        const adAccount = await sql.one<{ id: string }>(
          `insert into ad_accounts
             (org_id, brand_id, meta_act_id, name, currency, timezone_name, status)
           values ($1, $2, $3, $4, $5, $6, 'active')
           on conflict (org_id, meta_act_id) do update set
             name = excluded.name,
             currency = excluded.currency,
             timezone_name = excluded.timezone_name,
             status = 'active',
             disabled_reason = null
           returning id`,
          [orgId, brand!.id, account.metaActId, account.name, account.currency, account.timezoneName],
        );

        await sql.query(
          `insert into meta_credentials
             (ad_account_id, org_id, ciphertext, iv, auth_tag, scopes, expires_at,
              needs_reconnect, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, false, now())
           on conflict (ad_account_id) do update set
             ciphertext = excluded.ciphertext,
             iv = excluded.iv,
             auth_tag = excluded.auth_tag,
             expires_at = excluded.expires_at,
             needs_reconnect = false,
             updated_at = now()`,
          [
            adAccount!.id, orgId, pending.ciphertext, pending.iv, pending.auth_tag,
            ["ads_read", "business_management"], pending.token_expires_at,
          ],
        );
      }

      await sql.query(`delete from pending_connections where id = $1`, [pendingId]);
    });

    return NextResponse.redirect(new URL("/?connected=1", request.url), 303);
  } catch (err) {
    return bad(request, err instanceof Error ? err.message : "Could not link accounts");
  }
}

function bad(request: Request, message: string) {
  const target = new URL("/", request.url);
  target.searchParams.set("error", message);
  return NextResponse.redirect(target, 303);
}
