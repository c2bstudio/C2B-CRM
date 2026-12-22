import { createHmac, timingSafeEqual } from 'node:crypto';

/** Nobody reads and fills in a form faster than this. */
export const MIN_FILL_MS = 2000;

export const mac = (secret: string, text: string): Buffer => createHmac('sha256', secret).update(text).digest();
export function sameMac(expected: Buffer, given: string): boolean {
  const got = Buffer.from(given, 'base64url');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** The signed time a visitor opened a page, sent back with what they send. */
export function signOpened(secret: string, what: string): string {
  const at = Date.now();
  return `${at}.${mac(secret, `${what}.${at}`).toString('base64url')}`;
}

/** When the visitor opened it, or null when the API did not sign it. */
export function openedAt(secret: string, what: string, token: string): number | null {
  const [at, given] = token.split('.');
  if (!at || !given || !/^\d{13}$/.test(at)) return null;
  return sameMac(mac(secret, `${what}.${at}`), given) ? Number(at) : null;
}
