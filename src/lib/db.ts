import { Pool, type PoolClient } from "@neondatabase/serverless";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

/**
 * Run queries inside a transaction scoped to one organization.
 *
 * We use a real transaction (not the HTTP one-shot driver) because RLS reads
 * `app.org_id` from the session, and `set_config(..., true)` is transaction-local.
 * With the one-shot driver every statement lands on a different connection and
 * the setting is gone by the time the next query runs — RLS then denies
 * everything, or worse, a policy written with `true` fallback lets it through.
 */
export async function withOrg<T>(
  orgId: string,
  fn: (sql: TenantSql) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.org_id', $1, true)", [orgId]);
    const result = await fn(makeTenantSql(client, orgId));
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface TenantSql {
  readonly orgId: string;
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<R[]>;
  one<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<R | null>;
}

function makeTenantSql(client: PoolClient, orgId: string): TenantSql {
  return {
    orgId,
    async query<R>(text: string, params: unknown[] = []) {
      const res = await client.query(text, params);
      return res.rows as R[];
    },
    async one<R>(text: string, params: unknown[] = []) {
      const res = await client.query(text, params);
      return (res.rows[0] as R | undefined) ?? null;
    },
  };
}

/** Admin-scoped access. Only for cron/system paths that legitimately span tenants. */
export async function withSystem<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}
