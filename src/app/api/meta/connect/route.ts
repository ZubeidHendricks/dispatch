import { NextResponse } from "next/server";
import { requireOrgId, signState, UnauthorizedError } from "@/lib/auth";
import { authorizeUrl } from "@/lib/meta/oauth";

/** Kick off the Meta connect flow. State is signed and bound to the org. */
export async function GET() {
  try {
    const orgId = await requireOrgId();
    return NextResponse.redirect(authorizeUrl(signState(orgId)));
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
