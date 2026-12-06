import { eq, mfaKeyCheck, sql, withoutTenant, type Db } from '@c2b/db';
import { rows } from '../auth/auth.service.js';
import { openSecret, sealSecret } from './totp.js';

const PROBE = Buffer.from('c2b-mfa-key-check-v1');

const opens = (sealed: Buffer | Uint8Array, keyB64: string): Buffer | null => {
  try {
    return openSecret(Buffer.from(sealed), keyB64);
  } catch {
    return null;
  }
};

/**
 * Refuses to start with an MFA_ENCRYPTION_KEY other than the one 2FA secrets
 * were sealed with: a wrong but well-formed key would otherwise pass config
 * validation and lock every 2FA user out of authenticator codes.
 *
 * The first start records the key by sealing a known value. If people
 * already use 2FA by then, the API cannot check the key against their
 * secrets (the app role never reads them), so it refuses unless the operator
 * confirms with `recordWithUsers` (MFA_RECORD_KEY=true) that this is the
 * original key. Every start, the first included, reads the recorded value
 * back and must open it: two servers starting at once with different keys
 * cannot both pass.
 */
export async function assertMfaKey(db: Db, keyB64: string, opts: { recordWithUsers?: boolean } = {}): Promise<void> {
  const problem = await withoutTenant(db, async (tx) => {
    const [existing] = await tx.select({ id: mfaKeyCheck.id }).from(mfaKeyCheck).where(eq(mfaKeyCheck.id, 1));
    if (!existing) {
      const [users] = rows<{ yes: boolean }>(await tx.execute(sql`select auth_mfa_key_unrecorded_with_users() as yes`));
      if (users?.yes && !opts.recordWithUsers) return 'unrecorded';
      await tx.insert(mfaKeyCheck).values({ id: 1, sealed: sealSecret(PROBE, keyB64) }).onConflictDoNothing();
    }
    // A fresh read: sees the row another server recorded first, if one did.
    const [row] = await tx.select({ sealed: mfaKeyCheck.sealed }).from(mfaKeyCheck).where(eq(mfaKeyCheck.id, 1));
    return row && opens(row.sealed, keyB64)?.equals(PROBE) ? null : 'mismatch';
  });
  if (problem === 'unrecorded') {
    throw new Error('People already use two-factor sign-in but no MFA_ENCRYPTION_KEY is recorded yet. Start once with the original key and MFA_RECORD_KEY=true to record it (see README).');
  }
  if (problem === 'mismatch') {
    throw new Error('MFA_ENCRYPTION_KEY is not the key this database was set up with. Restore the original key (see README: it never changes).');
  }
}
