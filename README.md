# Dispatch

A weekly decision memo for every ad account an agency runs.

Dispatch reads a connected Meta ad account and writes the memo a strategist
would write — what's at cruising altitude, what's in turbulence and why, what to
consolidate, what to scale, what to leave alone. Read-only, once a week, in
prose that cites its own numbers.

Full plan, architecture and phase gates are kept outside this repo.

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
src/lib/auth.ts            Clerk org -> tenant uuid, signed OAuth state
src/app/                   Account list, connect picker, memo reader
src/app/api/meta/          OAuth connect / callback / link
src/workflows/             Durable workflows: nightly sync, weekly memo
src/app/api/cron/          Fan-out routes that start the runs
vercel.json                Cron schedule (sync 06:00 daily, memo 08:00 Mondays)
```

## Setup

```bash
npm install
cp .env.example .env.local     # fill in, then:
openssl rand -base64 32        # -> TOKEN_ENCRYPTION_KEY
```

`npm run db:push` reads `DATABASE_URL` from the **shell**, not `.env.local`
(npm scripts don't load it — that's Next.js at runtime). Export it first:

```bash
export DATABASE_URL='postgres://dispatch_app:...@host/dispatch'
npm run db:push
```

### Local Postgres

```bash
brew services start postgresql@17
createdb dispatch
psql -v ON_ERROR_STOP=1 postgres://localhost/dispatch -f db/schema.sql

# The app must NOT connect as a superuser or table owner — both bypass RLS.
psql postgres://localhost/dispatch <<'SQL'
create role dispatch_app login password 'localtest';
grant usage on schema public to dispatch_app;
grant select, insert, update, delete on all tables in schema public to dispatch_app;
alter default privileges in schema public
  grant select, insert, update, delete on tables to dispatch_app;
SQL

export DATABASE_URL='postgres://dispatch_app:localtest@localhost/dispatch'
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

**RLS is off unless you connect as the right role.** Postgres exempts superusers,
`BYPASSRLS` roles, and table owners from row-level security — the last one even
with `force row level security` set. Managed Postgres hands you an owner role by
default, so connecting with the string it gives you makes every tenant policy in
`schema.sql` decoration. Verified locally: as superuser, both tenants' rows were
visible; as `dispatch_app`, each org saw only its own and an unscoped query
returned zero rows.

**Ad names are untrusted input reaching a tool-using agent.** They're written by
people outside the customer's org. `tools.ts` fences everything Meta-sourced and
binds tenant scope in the closure — the model has no vocabulary for supplying an
org id. Keep it that way.

## Workflows

Both jobs run on the Workflow DevKit. Each ad-account level is its own step, so
an ad-level timeout retries alone instead of re-running pulls already paid for.

```bash
npx workflow web            # run inspector
npx workflow inspect runs
```

Three things the decomposition is deliberately shaped around:

- **Tokens never cross a step boundary.** Step arguments and return values are
  persisted into the durable run record, so each step loads and decrypts its own
  credential rather than accepting a live Meta token as a parameter.
- **No clock reads in workflow context.** `new Date()` is non-deterministic on
  replay — it would silently report on a different window than the steps pulled.
  Windows resolve in a step, or in the cron route before `start()`.
- **Retry policy matches the failure.** A revoked token is a `FatalError`
  (retrying it all night burns shared quota and can never succeed); Meta's own
  throttling is a `RetryableError` with a real delay.

## Connect flow

`/api/meta/connect` -> Meta -> `/api/meta/callback` -> `/connect` picker ->
`/api/meta/link`. Two details worth keeping:

- The org comes from the **signed state**, not the session. A user may switch
  orgs in another tab mid-flow, and binding the account to whichever org is
  active on return is how accounts land in the wrong tenant.
- The exchanged token goes straight into `pending_connections` sealed. The
  browser only ever holds an opaque id — never a live Meta credential.

## Not yet wired

- **Markdown rendering.** Memos render as preformatted text. A renderer is the
  obvious next step; half-parsed markdown would be worse than none.
- **Delivery.** Memos are stored, not sent. Slack vs in-app is still open.
- **Creative sync.** `creatives` table exists; nothing populates it.
