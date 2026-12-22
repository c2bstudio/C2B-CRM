import { sql } from 'drizzle-orm';
import type { Db } from './tenant.js';

export interface ConnectionReport {
  user: string;
  superuser: boolean;
  bypassRls: boolean;
  ownsTables: boolean;
  inheritsPrivileges: boolean;
  /** May do work across workspaces (the job_runner role): the worker must, the API must not. */
  runsJobs: boolean;
}

/**
 * Checks the login the app connected with. In production it must be the
 * restricted crm_app role (crm_worker for the worker): not a superuser, no BYPASSRLS, owning no tables and
 * not inheriting app_user's privileges, so a query that skips withTenant()
 * fails with "permission denied" instead of reading across workspaces.
 */
export async function inspectConnection(db: Db): Promise<ConnectionReport> {
  const res = (await db.execute(sql`
    select r.rolname as user, r.rolsuper as superuser, r.rolbypassrls as bypass_rls, r.rolinherit as inherits,
           exists (select 1 from pg_tables t where t.schemaname = 'public' and t.tableowner = current_user) as owns_tables,
           exists (select 1 from pg_roles j where j.rolname = 'job_runner' and pg_has_role(current_user, j.oid, 'member')) as runs_jobs
    from pg_roles r where r.rolname = current_user`)) as unknown as {
    rows: { user: string; superuser: boolean; bypass_rls: boolean; inherits: boolean; owns_tables: boolean; runs_jobs: boolean }[];
  };
  const r = res.rows[0];
  if (!r) throw new Error('Could not read the current database role');
  return { user: r.user, superuser: r.superuser, bypassRls: r.bypass_rls, ownsTables: r.owns_tables, inheritsPrivileges: r.inherits, runsJobs: r.runs_jobs };
}

export function connectionProblems(r: ConnectionReport, app: 'api' | 'worker'): string[] {
  const problems: string[] = [];
  if (r.superuser) problems.push('is a superuser');
  if (r.bypassRls) problems.push('has BYPASSRLS');
  if (r.ownsTables) problems.push('owns application tables');
  if (r.inheritsPrivileges) problems.push('inherits table privileges (create it NOINHERIT)');
  if (app === 'api' && r.runsJobs) problems.push('can work across workspaces (that is for the worker only)');
  if (app === 'worker' && !r.runsJobs) problems.push('cannot run the jobs that work across workspaces');
  return problems;
}

/** Throws in production when the login could bypass row-level security or is the other app's; warns elsewhere. */
export async function assertSafeConnection(db: Db, app: 'api' | 'worker', { strict }: { strict: boolean }): Promise<void> {
  const report = await inspectConnection(db);
  const problems = connectionProblems(report, app);
  if (!problems.length) return;
  const message = `Database login "${report.user}" ${problems.join(', ')}. Use the ${app === 'api' ? 'crm_app' : 'crm_worker'} role (see README).`;
  if (strict) throw new Error(message);
  console.warn(`[security] ${message} Allowed outside production only.`);
}

/**
 * Takes the job queue away from the API's login. An older worker used it as
 * crm_app, and migration 0035 leaves it that until the new worker is running.
 */
export async function takeOverQueue(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`revoke all on all tables in schema pgboss from crm_app`);
    await tx.execute(sql`revoke all on all sequences in schema pgboss from crm_app`);
    await tx.execute(sql`revoke all on all functions in schema pgboss from crm_app`);
    await tx.execute(sql`revoke all on schema pgboss from crm_app`);
  });
}
