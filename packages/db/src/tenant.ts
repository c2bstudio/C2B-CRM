import { sql } from 'drizzle-orm';
import { currentTrace } from '@c2b/log';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import type * as schema from './schema.js';

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export interface TenantContext {
  /** The workspace every query in this transaction is limited to. */
  workspaceId: string;
  /** The user, portal user or API key acting; written to audit logs. */
  actorId?: string | null;
  /** Staff requests and jobs use 'app'; the client portal uses 'portal'. */
  role?: 'app' | 'portal';
  /** The client's session, as the hex of its token's hash: a request reads nothing more once it has ended. */
  portalSession?: string;
}

const ROLE = { app: 'app_user', portal: 'portal_user' } as const;

/**
 * Tags the transaction with the current request or job id, in the same
 * statement as the role (no extra round trip). It shows as application_name
 * in pg_stat_activity and in Postgres slow-query logs, and reverts when the
 * transaction ends.
 */
function traceTag() {
  const t = currentTrace();
  if (!t) return sql``;
  const tag = `c2b:${t.job ? `${t.job}:` : ''}${t.requestId}`.slice(0, 63);
  return sql`, set_config('application_name', ${tag}, true)`;
}

/**
 * Runs `fn` in a transaction limited to one workspace by row-level security.
 * SET LOCAL semantics (the `true` argument) last only for the transaction, so
 * this is safe with Supavisor's transaction pooling. Role and context are set
 * in a single statement: one round trip instead of two on every request.
 */
export async function withTenant<T>(db: Db, ctx: TenantContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const role = ROLE[ctx.role ?? 'app'];
  if (!role) throw new Error(`Unknown tenant role: ${String(ctx.role)}`);
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('role', ${role}, true),
                 set_config('app.workspace_id', ${ctx.workspaceId}, true),
                 set_config('app.actor_id', ${ctx.actorId ?? ''}, true),
                 set_config('app.portal_session', ${ctx.portalSession ?? ''}, true)${traceTag()}`,
    );
    return fn(tx);
  });
}

/**
 * For the few queries that run before a workspace is known: sign-in and
 * session checks, which go through the auth_* database functions. Runs as
 * app_user with no workspace, so every tenant table reads as empty. `actorId`
 * is set once the user is known (after the password check).
 */
export async function withoutTenant<T>(db: Db, fn: (tx: Tx) => Promise<T>, opts: { actorId?: string } = {}): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('role', 'app_user', true), set_config('app.actor_id', ${opts.actorId ?? ''}, true)${traceTag()}`,
    );
    return fn(tx);
  });
}

/**
 * For scheduled jobs that work across all workspaces. The role reads no table:
 * it can only call the functions granted to it. Never use it for a request.
 */
export async function asJobRunner<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('role', 'job_runner', true)${traceTag()}`);
    return fn(tx);
  });
}

/**
 * For what a provider's webhook tells us, once its signature or key was checked. The role reads no table either,
 * and a request made for a workspace cannot take its place.
 */
export async function asWebhook<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('role', 'webhook_caller', true)${traceTag()}`);
    return fn(tx);
  });
}

/**
 * Inside withoutTenant(), once the workspace is known (an invitation was
 * accepted, a session moved): limits the rest of the transaction to it, so
 * the auth step and its audit record commit or roll back together.
 */
export async function enterWorkspace(tx: Tx, workspaceId: string): Promise<void> {
  await tx.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);
}
