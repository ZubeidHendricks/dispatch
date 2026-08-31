import { auth } from "@clerk/nextjs/server";
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import { withSystem } from "@/lib/db";

/**
 * Clerk org -> our organizations row.
 *
 * Every tenant-scoped query needs our own uuid, not Clerk's string id, because
 * that uuid is what RLS compares against. This resolves and lazily provisions
 * the row on first use so a new agency doesn't need a separate signup step.
 */
export async function requireOrgId(): Promise<string> {
  const { orgId: clerkOrgId, userId } = await auth();

  if (!userId) throw new UnauthorizedError("Not signed in");
  if (!clerkOrgId) {
    // Dispatch is sold to agencies, so a personal account with no org has
    // nothing to show. Clerk's org switcher is the fix, not an error page.
    throw new UnauthorizedError("Select an organization to continue");
  }

  return withSystem(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `insert into organizations (clerk_org_id, name)
         values ($1, $1)
       on conflict (clerk_org_id) do update set clerk_org_id = excluded.clerk_org_id
       returning id`,
      [clerkOrgId],
    );
    return rows[0]!.id;
  });
}

export class UnauthorizedError extends Error {
  readonly status = 401;
}

/**
 * Signed OAuth state.
 *
 * The state parameter comes back from Meta through the user's browser, so it is
 * attacker-reachable: without a signature, someone could hand a victim a
 * callback URL that binds *their* ad account to the victim's org. Signing binds
 * the round trip to one org and a short expiry.
 */
const STATE_TTL_MS = 10 * 60 * 1000;

export function signState(orgId: string): string {
  const payload = `${orgId}.${Date.now()}.${randomBytes(8).toString("hex")}`;
  const mac = hmac(payload);
  return `${Buffer.from(payload).toString("base64url")}.${mac}`;
}

export function verifyState(state: string): { orgId: string } {
  const [encoded, mac] = state.split(".");
  if (!encoded || !mac) throw new Error("Malformed OAuth state");

  const payload = Buffer.from(encoded, "base64url").toString("utf8");
  const expected = hmac(payload);

  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new Error("OAuth state signature does not verify");
  }

  const [orgId, issuedAt] = payload.split(".");
  if (!orgId || !issuedAt) throw new Error("Malformed OAuth state payload");
  if (Date.now() - Number(issuedAt) > STATE_TTL_MS) {
    throw new Error("OAuth state expired — start the connect flow again");
  }

  return { orgId };
}

function hmac(payload: string): string {
  const secret = process.env.OAUTH_STATE_SECRET;
  if (!secret) throw new Error("OAUTH_STATE_SECRET is not set");
  return createHmac("sha256", secret).update(payload).digest("base64url");
}
