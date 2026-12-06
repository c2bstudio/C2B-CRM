import { eq, mfaKeyCheck, withoutTenant, type Db } from '@c2b/db';
import { openSecret, sealSecret } from './totp.js';

const PROBE = Buffer.from('c2b-mfa-key-check-v1');

/**
 * Refuses to start with an MFA_ENCRYPTION_KEY other than the one 2FA secrets
 * were sealed with: a wrong but well-formed key would otherwise pass config
 * validation and lock every 2FA user out of authenticator codes. The first
 * start seals a known value; every later start must be able to open it.
 */
export async function assertMfaKey(db: Db, keyB64: string): Promise<void> {
  const ok = await withoutTenant(db, async (tx) => {
    const [row] = await tx.select({ sealed: mfaKeyCheck.sealed }).from(mfaKeyCheck).where(eq(mfaKeyCheck.id, 1));
    if (!row) {
      await tx.insert(mfaKeyCheck).values({ id: 1, sealed: sealSecret(PROBE, keyB64) }).onConflictDoNothing();
      return true;
    }
    try {
      return openSecret(Buffer.from(row.sealed), keyB64).equals(PROBE);
    } catch {
      return false;
    }
  });
  if (!ok) {
    throw new Error('MFA_ENCRYPTION_KEY is not the key this database was set up with. Restore the original key (see README: it never changes).');
  }
}
