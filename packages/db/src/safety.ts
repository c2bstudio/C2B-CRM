import { sql } from 'drizzle-orm';
import type { Db } from './tenant.js';

export interface ConnectionReport {
  user: string;
  superuser: boolean;
  bypassRls: boolean;
  ownsTables: boolean;
  inheritsPrivileges: boolean;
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
           exists (select 1 from pg_tables t where t.schemaname = 'public' and t.tableowner = current_user) as owns_tables
    from pg_roles r where r.rolname = current_user`)) as unknown as {
    rows: { user: string; superuser: boolean; bypass_rls: boolean; inherits: boolean; owns_tables: boolean }[];
  };
  const r = res.rows[0];
  if (!r) throw new Error('Could not read the current database role');
  return { user: r.user, superuser: r.superuser, bypassRls: r.bypass_rls, ownsTables: r.owns_tables, inheritsPrivileges: r.inherits };
}

export function connectionProblems(r: ConnectionReport): string[] {
  const problems: string[] = [];
  if (r.superuser) problems.push('is a superuser');
  if (r.bypassRls) problems.push('has BYPASSRLS');
  if (r.ownsTables) problems.push('owns application tables');
  if (r.inheritsPrivileges) problems.push('inherits table privileges (create it NOINHERIT)');
  return problems;
}

/** Throws in production when the login could bypass row-level security; warns elsewhere. */
export async function assertSafeConnection(db: Db, { strict }: { strict: boolean }): Promise<void> {
  const report = await inspectConnection(db);
  const problems = connectionProblems(report);
  if (!problems.length) return;
  const message = `Database login "${report.user}" ${problems.join(', ')}. Use the crm_app or crm_worker role (see README).`;
  if (strict) throw new Error(message);
  console.warn(`[security] ${message} Allowed outside production only.`);
}
