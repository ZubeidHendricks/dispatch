import { NextResponse } from "next/server";
import { verifyState } from "@/lib/auth";
import { exchangeCode, listAdAccounts } from "@/lib/meta/oauth";
import { seal } from "@/lib/crypto";
import { withOrg } from "@/lib/db";

/**
 * Meta OAuth callback.
 *
 * The org is taken from the *signed state*, never from the session. The user
 * may have switched orgs in another tab mid-flow, and binding an ad account to
 * whichever org happens to be active on return is how accounts end up attached
 * to the wrong tenant.
 *
 * The exchanged token goes straight into `pending_connections` (sealed) rather
 * than a cookie or a hidden field. The browser only ever sees an opaque id.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error_description") ?? url.searchParams.get("error");

  if (error) return redirectWith(request, `Meta declined the connection: ${error}`);
  if (!code || !state) return redirectWith(request, "Meta callback was missing code or state");

  let orgId: string;
  try {
    ({ orgId } = verifyState(state));
  } catch (err) {
    return redirectWith(request, err instanceof Error ? err.message : "Invalid OAuth state");
  }

  try {
    const { token, expiresAt } = await exchangeCode(code);
    const discovered = await listAdAccounts(token);

    if (discovered.length === 0) {
      return redirectWith(request, "That Meta user has no active ad accounts to connect");
    }

    const sealed = seal(token);
    const pendingId = await withOrg(orgId, async (sql) => {
      const row = await sql.one<{ id: string }>(
        `insert into pending_connections
           (org_id, ciphertext, iv, auth_tag, expires_at, token_expires_at, discovered)
         values ($1, $2, $3, $4, now() + interval '15 minutes', $5, $6)
         returning id`,
        [orgId, sealed.ciphertext, sealed.iv, sealed.authTag, expiresAt, JSON.stringify(discovered)],
      );
      return row!.id;
    });

    return NextResponse.redirect(new URL(`/connect?pending=${pendingId}`, request.url));
  } catch (err) {
    return redirectWith(request, err instanceof Error ? err.message : "Connect failed");
  }
}

function redirectWith(request: Request, message: string) {
  const target = new URL("/", request.url);
  target.searchParams.set("error", message);
  return NextResponse.redirect(target);
}
