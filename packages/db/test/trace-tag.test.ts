import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { runWithTrace } from '@c2b/log';
import { withoutTenant, withTenant } from '../src/tenant.js';
import { seedWorkspace, testDb } from './helpers.js';

const appName = async (fn: (f: (tx: any) => Promise<string>) => Promise<string>) =>
  fn(async (tx) => ((await tx.execute(sql`select current_setting('application_name') as n`)) as { rows: { n: string }[] }).rows[0]!.n);

describe('transactions carry the request or job id', () => {
  it('tags tenant and pre-tenant transactions, and reverts afterwards', async () => {
    const { db, pg } = await testDb();
    const ws = await seedWorkspace(db, 'Tag');
    const before = (await pg.query<{ n: string }>(`select current_setting('application_name') as n`)).rows[0]!.n;

    await runWithTrace({ requestId: 'req-abc12345' }, async () => {
      expect(await appName((f) => withTenant(db, { workspaceId: ws }, f))).toBe('c2b:req-abc12345');
      expect(await appName((f) => withoutTenant(db, f))).toBe('c2b:req-abc12345');
    });
    await runWithTrace({ requestId: 'job-abc12345', job: 'sessions.sweep' }, async () => {
      expect(await appName((f) => withoutTenant(db, f))).toBe('c2b:sessions.sweep:job-abc12345');
    });

    expect(await appName((f) => withoutTenant(db, f))).toBe(before);
    expect((await pg.query<{ n: string }>(`select current_setting('application_name') as n`)).rows[0]!.n).toBe(before);
  });
});
