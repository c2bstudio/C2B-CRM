import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * TOTP (RFC 6238): HMAC-SHA1, 6 digits, 30-second steps, the format every
 * authenticator app supports. Written out instead of pulling in a library:
 * it is 40 lines, and fewer dependencies means less to audit.
 */
const STEP_SECONDS = 30;
const DIGITS = 6;
/** Accept the previous and next step too, for phone clocks that drift. */
const WINDOW = 1;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export const newTotpSecret = (): Buffer => randomBytes(20);   // 160 bits, as RFC 4226 recommends

export function currentStep(now = Date.now()): number {
  return Math.floor(now / 1000 / STEP_SECONDS);
}

export function totpAt(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', secret).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0xf;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return code.toString().padStart(DIGITS, '0');
}

/** The time step the code matches (for replay protection), or null. Constant-time compare. */
export function matchTotp(secret: Buffer, code: string, now = Date.now()): number | null {
  const given = Buffer.from(code.padEnd(DIGITS, ' ').slice(0, DIGITS));
  const step = currentStep(now);
  let found: number | null = null;
  for (let s = step - WINDOW; s <= step + WINDOW; s++) {
    if (timingSafeEqual(given, Buffer.from(totpAt(secret, s))) && found === null) found = s;
  }
  return found;
}

export function otpauthUrl(secret: Buffer, account: string, by = 'C2B CRM'): string {
  // A colon ends the issuer in this format.
  const issuer = by.replace(/\s*:\s*/g, ' ').trim() || 'C2B CRM';
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({ secret: base32Encode(secret), issuer, algorithm: 'SHA1', digits: String(DIGITS), period: String(STEP_SECONDS) });
  return `otpauth://totp/${label}?${params}`;
}

// Recovery codes ----------------------------------------------------------------

/** Ten one-time codes such as "k7m2q-xh4ta", 50 random bits each. Stored only as SHA-256. */
export function newRecoveryCodes(count = 10): string[] {
  return Array.from({ length: count }, () => {
    const raw = base32Encode(randomBytes(7)).slice(0, 10).toLowerCase();
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
}

export const hashRecoveryCode = (code: string): string =>
  createHash('sha256').update(code.toLowerCase().replace(/-/g, '')).digest('hex');

// Secret encryption at rest -----------------------------------------------------

/** AES-256-GCM: iv (12) | tag (16) | ciphertext. A stolen database alone does not reveal TOTP secrets. */
export function sealSecret(secret: Buffer, keyB64: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keyB64, 'base64'), iv);
  const body = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function openSecret(sealed: Buffer, keyB64: string): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(keyB64, 'base64'), sealed.subarray(0, 12));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
}

// Sign-in challenges --------------------------------------------------------------

/**
 * After a correct password, a user with 2FA gets a signed challenge instead of
 * a session: "user X passed step one, until time T". Five minutes, HMAC-signed,
 * so the server keeps no state for half-finished sign-ins.
 */
export interface Challenge {
  userId: string;
  /** SHA-256 of an invitation token sent with sign-in, accepted once the second factor passes. */
  invite?: string;
  /** Names the password hash step one checked; a password change since makes the challenge useless. */
  passwordStamp: string;
  /** Names the 2FA setup step one saw; a reset or a new setup since makes the challenge useless. */
  mfaStamp?: string;
}

/** A short, one-way name for a sealed TOTP secret: a new setup has a new secret, so a new stamp. */
export const mfaStampOf = (sealed: Buffer | Uint8Array) => createHash('sha256').update(sealed).digest('base64url').slice(0, 22);

export function signChallenge(c: Challenge, secret: string, ttlMs = 5 * 60_000, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ u: c.userId, i: c.invite, p: c.passwordStamp, m: c.mfaStamp, e: now + ttlMs, n: randomBytes(8).toString('hex') })).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(`mfa.${body}`).digest('base64url')}`;
}

export function readChallenge(token: string, secret: string, now = Date.now()): Challenge | null {
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const expected = createHmac('sha256', secret).update(`mfa.${body}`).digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const { u, i, p, m, e } = JSON.parse(Buffer.from(body, 'base64url').toString()) as { u?: unknown; i?: unknown; p?: unknown; m?: unknown; e?: unknown };
    if (typeof u !== 'string' || typeof p !== 'string' || typeof e !== 'number' || e <= now) return null;
    return { userId: u, passwordStamp: p, ...(typeof i === 'string' && { invite: i }), ...(typeof m === 'string' && { mfaStamp: m }) };
  } catch {
    return null;
  }
}
