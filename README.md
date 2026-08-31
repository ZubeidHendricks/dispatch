# Dispatch

A weekly decision memo for every ad account an agency runs.

Dispatch reads a connected Meta ad account and writes the memo a strategist
would write — what's at cruising altitude, what's in turbulence and why, what to
consolidate, what to scale, what to leave alone. Read-only, once a week, in
prose that cites its own numbers.

Full plan, architecture and phase gates: `docs/build-plan.html`.

## Phase 1 scope

**Read-only.** No writes to any ad account — no budget changes, no pausing.
That line holds until Phase 3, after App Review and after the memo has earned
trust. See the build plan for why.

## Layout

```
db/schema.sql              Postgres schema, closed finding enum, RLS policies
src/lib/db.ts              Tenant-scoped transactions (RLS reads app.org_id)
src/lib/crypto.ts          AES-256-GCM sealing for Meta tokens
src/lib/meta/governor.ts   Postgres-backed rate governor (app + per-account)
src/lib/meta/client.ts     Graph API wrapper, error classification, usage headers
src/lib/meta/insights.ts   Async insights report jobs
src/lib/meta/oauth.ts      Connect flow, ads_read only, token expiry tracking
src/lib/agent/schema.ts    Closed finding set + citation shape
src/lib/agent/tools.ts     Five read-only, tenant-bound tools
src/lib/agent/memo.ts      Two-pass generation + citation validation
src/workflows/             Nightly sync, weekly memo
```

## Setup

```bash
npm install
cp .env.example .env.local     # fill in, then:
openssl rand -base64 32        # -> TOKEN_ENCRYPTION_KEY
npm run db:push
npm run dev
```

## Three things that will bite you

**Meta's rate limits are app-scoped, not per-tenant.** Every customer shares one
ceiling. `src/lib/meta/governor.ts` is Postgres-backed for exactly this reason —
an in-process bucket can't see other lambdas spending the same quota. Tune the
limits from observed `x-app-usage` headers; don't guess upward.

**Business verification is the critical path.** It's paperwork, not code, and
it's slow. File in week one. Standard Access carries the beta indefinitely, so
review gates GA rather than progress.

**Ad names are untrusted input reaching a tool-using agent.** They're written by
people outside the customer's org. `tools.ts` fences everything Meta-sourced and
binds tenant scope in the closure — the model has no vocabulary for supplying an
org id. Keep it that way.

## Not yet wired

- **WDK wrapper.** `src/workflows/*` are written as discrete retryable steps but
  are plain functions; wrap them against the current Vercel Workflow API rather
  than a guessed signature.
- **App shell.** No pages yet — the memo reader, connect flow and account list.
- **Delivery.** Memos are stored, not sent. Slack vs in-app is still open.
- **Creative sync.** `creatives` table exists; nothing populates it.
