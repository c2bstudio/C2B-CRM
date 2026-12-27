import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { readText } from './answer.js';
import { openCredential } from './razorpay.js';
import { plainName } from './email.js';
import { asJobRunner, type Db } from './tenant.js';

/** Someone's Google account: signing in to it, their calendar's busy times, and their meetings in it. */

export interface GoogleSetup { clientId: string; clientSecret: string }
/** Null, and Google off, until both are set. */
export function googleSetup(env: NodeJS.ProcessEnv = process.env): GoogleSetup | null {
  const clientId = env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret) throw new Error('Invalid environment: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET go together');
  return { clientId, clientSecret };
}

/** Google no longer takes the token: the person must connect again. */
export class GoogleRefused extends Error {}
/** Not reachable, or too busy: worth another try. */
export class GoogleTrouble extends Error {
  /** `unsure`: the request may have been carried out all the same. */
  constructor(message: string, readonly unsure = false) { super(message); }
}

/** What a person connects Google for. */
export type GoogleUse = 'calendar' | 'mail';
const SCOPES: Record<GoogleUse, string[]> = {
  calendar: ['https://www.googleapis.com/auth/calendar.freebusy', 'https://www.googleapis.com/auth/calendar.events.owned'],
  mail: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
};
export const googleOwner = (accountId: string): string => `google.${accountId}`;

/** Where someone goes to allow us in. `verifier` stays with us until the code comes back (PKCE). */
export function googleConsentUrl(setup: GoogleSetup, redirectUri: string, state: string, verifier: string, uses: GoogleUse[]): string {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: setup.clientId, redirect_uri: redirectUri, response_type: 'code', scope: ['openid', 'email', ...uses.flatMap((u) => SCOPES[u])].join(' '), state,
    // Asked each time: only then does Google hand out a token that lasts.
    access_type: 'offline', prompt: 'consent',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  }).toString();
  return url.href;
}

async function tokenCall(setup: GoogleSetup, form: Record<string, string>, go: typeof fetch, gone?: AbortSignal): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const res = await go('https://oauth2.googleapis.com/token', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(gone ? [gone] : [])]), headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: setup.clientId, client_secret: setup.clientSecret, ...form }).toString(),
    });
    return { status: res.status, body: JSON.parse(await readText(res)) as Record<string, unknown> };
  } catch {
    throw new GoogleTrouble('Google could not be reached');
  }
}

export interface GoogleGrant { email: string; refreshToken: string; accessToken: string; allowed: GoogleUse[] }
/** Trades the code Google sent back. Null when it is not one we may use; `allowed` leaves out what had a box unticked. */
export async function googleExchange(setup: GoogleSetup, code: string, verifier: string, redirectUri: string, go: typeof fetch = fetch): Promise<GoogleGrant | null> {
  const { status, body } = await tokenCall(setup, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri }, go);
  if (status === 429 || status >= 500) throw new GoogleTrouble(`Google answered ${status}`);
  if (status !== 200 || typeof body.refresh_token !== 'string' || typeof body.id_token !== 'string' || typeof body.access_token !== 'string') return null;
  // Straight from Google over TLS, so its signature needs no check of its own.
  const said = JSON.parse(Buffer.from(body.id_token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { aud?: unknown; email?: unknown };
  if (said.aud !== setup.clientId || typeof said.email !== 'string') return null;
  const scopes = new Set(String(body.scope ?? '').split(' '));
  return { email: said.email, refreshToken: body.refresh_token, accessToken: body.access_token, allowed: (['calendar', 'mail'] as const).filter((u) => SCOPES[u].every((s) => scopes.has(s))) };
}

/** Our side ended this while it was in hand. */
export class GoogleStopped extends GoogleTrouble {}
/** `still` is asked right before every request, reads and new tokens too: disconnecting may have come in between. */
export interface GoogleAccount { id: string; refresh_token: Uint8Array; still: () => Promise<boolean> }
/** How often a request that goes on is asked about again. The note that it is out (account_call) lasts fifteen seconds. */
const LOOK_EVERY = 2_000;
export const stillConnected = async (account: GoogleAccount): Promise<void> => {
  if (!(await account.still())) throw new GoogleStopped('No longer connected');
};
/** One request, cut off soon after the account is gone, or once nobody can say whether it is. */
async function whileConnected<T>(account: GoogleAccount, work: (gone: AbortSignal) => Promise<T>): Promise<T> {
  await stillConnected(account);
  const gone = new AbortController();
  let seen = Date.now();
  let look: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (Date.now() - seen > 4 * LOOK_EVERY) gone.abort();
    if (look || gone.signal.aborted) return;
    const at = Date.now();
    look = account.still().then((ok) => { if (ok) seen = at; else gone.abort(); }, () => {}).finally(() => { look = null; });
  }, LOOK_EVERY);
  try {
    return await work(gone.signal);
  } finally {
    clearInterval(timer);
    await look; // or it would note the call as out after it ended
  }
}
/** Access tokens last an hour; each is used for up to 50 minutes by this process. */
const tokens = new Map<string, { of: string; token: string; until: number }>();
async function accessToken(setup: GoogleSetup, key: Buffer, account: GoogleAccount, go: typeof fetch): Promise<string> {
  const of = createHash('sha256').update(account.refresh_token).digest('hex');
  const had = tokens.get(account.id);
  if (had && had.of === of && had.until > Date.now()) return had.token;
  let refresh: string;
  // Sealed with a server key we no longer have: trying again never helps, connecting again does.
  try { refresh = openCredential(key, googleOwner(account.id), account.refresh_token); } catch { throw new GoogleRefused('This token cannot be read any more'); }
  const { status, body } = await whileConnected(account, (gone) => tokenCall(setup, { grant_type: 'refresh_token', refresh_token: refresh }, go, gone));
  if (body.error === 'invalid_grant') throw new GoogleRefused('Google no longer takes this token');
  if (status !== 200 || typeof body.access_token !== 'string') throw new GoogleTrouble(`Google answered ${status}`);
  if (tokens.size > 5000) tokens.clear();
  tokens.set(account.id, { of, token: body.access_token, until: Date.now() + Math.min(Number(body.expires_in) || 0, 3600) * 1000 - 600_000 });
  return body.access_token;
}

/** What is sent as it is, not as JSON. */
export interface RawBody { type: string; bytes: Buffer }
interface Answer { status: number; body: Record<string, unknown> }
const call = (setup: GoogleSetup, key: Buffer, account: GoogleAccount, method: string, path: string, body: object | undefined, go: typeof fetch): Promise<Answer> =>
  googleCall(setup, key, account, method, `https://www.googleapis.com/calendar/v3/${path}`, body, go, 10_000);
/** One call as this person. */
export async function googleCall(setup: GoogleSetup, key: Buffer, account: GoogleAccount, method: string, url: string, body: object | RawBody | undefined, go: typeof fetch, ms = 15_000): Promise<Answer> {
  const raw = body && 'bytes' in body ? body as RawBody : null;
  for (let again = false; ; again = true) {
    const token = await accessToken(setup, key, account, go);
    let res: Response;
    let text: string;
    try {
      [res, text] = await whileConnected(account, async (gone) => {
        const res = await go(url, {
          method, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(ms), gone]), headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': raw?.type ?? 'application/json' }) }, ...(body && { body: raw ? new Uint8Array(raw.bytes) : JSON.stringify(body) }),
        });
        return [res, await readText(res, 60_000_000)] as const; // a mail with its files
      });
    } catch (err) {
      if (err instanceof GoogleStopped) throw err;
      throw new GoogleTrouble('Google could not be reached', true);
    }
    if (res.status === 401) {
      tokens.delete(account.id);
      if (again) throw new GoogleTrouble('Google answered 401');
      continue;
    }
    if (res.status === 429 || res.status >= 500) throw new GoogleTrouble(`Google answered ${res.status}`, res.status >= 500);
    try { return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} }; } catch { throw new GoogleTrouble('Google answered something else', res.ok); }
  }
}

const DAY = 86_400_000;
/** When the person's main calendar is taken, from now until `until`: [from, to] pairs. */
export async function googleBusy(setup: GoogleSetup, key: Buffer, account: GoogleAccount, until: Date, go: typeof fetch = fetch): Promise<[string, string][]> {
  const from = Date.now() - DAY;
  const parts: Promise<[string, string][]>[] = [];
  // In pieces: Google refuses a range of many months.
  for (let at = from; at < until.getTime(); at += 45 * DAY) {
    parts.push((async () => {
      const a = await call(setup, key, account, 'POST', 'freeBusy', { timeMin: new Date(at).toISOString(), timeMax: new Date(Math.min(at + 45 * DAY, until.getTime())).toISOString(), items: [{ id: 'primary' }] }, go);
      const cal = (a.body.calendars as Record<string, { busy?: { start: string; end: string }[]; errors?: unknown[] }> | undefined)?.primary;
      if (a.status !== 200 || !cal || cal.errors?.length || !Array.isArray(cal.busy)) throw new GoogleTrouble(`Google answered ${a.status}`);
      return cal.busy.map((b): [string, string] => [b.start, b.end]);
    })());
  }
  return (await Promise.all(parts)).flat();
}

interface Due {
  booking_id: string; account_id: string; workspace_id: string; user_id: string; refresh_token: Uint8Array; lease: number; wanted: boolean; there: boolean; meet: boolean; starts_at: string | Date; ends_at: string | Date;
  title: string; location: string | null; name: string; email: string;
}
interface CalendarEvent { hangoutLink?: string; conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[]; createRequest?: { status?: { statusCode?: string } } } }

/** Nothing is put in later than this after it was taken in hand: another worker may have settled it by then (calendar_claim leaves two minutes). */
const WRITE_WITHIN = 60_000;

/**
 * Ours to choose (a-v and 0-9), so a lost answer never makes a second event. One for each host: two of them may share a
 * calendar, and taking the meeting out for one must not take it from the other.
 */
export const eventId = (booking: string, host: string): string => createHash('sha256').update(`${booking}.${host}`).digest('hex').slice(0, 32);

/** Takes a meeting out of a calendar; its visitor hears so from Google. False: try again. */
async function removeEvent(setup: GoogleSetup, key: Buffer, d: Pick<Due, 'booking_id' | 'account_id' | 'user_id' | 'refresh_token'>, there: boolean, go: typeof fetch, still: () => Promise<boolean>): Promise<boolean> {
  const account: GoogleAccount = { id: d.account_id, refresh_token: d.refresh_token, still };
  const at = `calendars/primary/events/${eventId(d.booking_id, d.user_id)}`;
  if (!there) {
    // Never written as far as we know, but an answer may have been lost.
    const seen = await call(setup, key, account, 'GET', at, undefined, go);
    if (seen.status === 404 || seen.body.status === 'cancelled') return true;
  }
  return [200, 204, 404, 410].includes((await call(setup, key, account, 'DELETE', `${at}?sendUpdates=all`, undefined, go)).status);
}

async function writeEvent(setup: GoogleSetup, key: Buffer, d: Due, go: typeof fetch, taken: number, still: () => Promise<boolean>): Promise<{ result: 'done' | 'retry'; there: boolean; meet: string | null }> {
  const account: GoogleAccount = { id: d.account_id, refresh_token: d.refresh_token, still };
  const id = eventId(d.booking_id, d.user_id);
  const at = `calendars/primary/events/${id}`;
  if (!d.wanted) {
    return (await removeEvent(setup, key, d, d.there, go, still)) ? { result: 'done', there: false, meet: null } : { result: 'retry', there: d.there, meet: null };
  }
  if (Date.now() - taken > WRITE_WITHIN) return { result: 'retry', there: d.there, meet: null };
  // Google mails this to an address a visitor typed, which may be anyone's: only the name of what they wrote goes along, and no link in it.
  const name = plainName(d.name);
  const event = {
    status: 'confirmed', summary: `${d.title}: ${name}`, start: { dateTime: new Date(d.starts_at).toISOString() }, end: { dateTime: new Date(d.ends_at).toISOString() },
    location: d.location ?? '', attendees: [{ email: d.email, displayName: name }],
    ...(d.meet && { conferenceData: { createRequest: { requestId: id, conferenceSolutionKey: { type: 'hangoutsMeet' } } } }),
  };
  const query = 'conferenceDataVersion=1&sendUpdates=all';
  let a: Answer | null = d.there ? null : await call(setup, key, account, 'POST', `calendars/primary/events?${query}`, { id, ...event }, go);
  // There already: an answer was lost, or it was cancelled before and comes back.
  if (!a || a.status === 409) a = await call(setup, key, account, 'PATCH', `${at}?${query}`, event, go);
  if (a.status === 404 || a.status === 410) return { result: 'retry', there: false, meet: null };
  if (a.status !== 200) return { result: 'retry', there: d.there, meet: null };
  if (!d.meet) return { result: 'done', there: true, meet: null };
  const said = a.body as CalendarEvent;
  const link = said.conferenceData?.entryPoints?.find((e) => e.entryPointType === 'video')?.uri ?? said.hangoutLink ?? null;
  if (link?.startsWith('https://meet.google.com/')) return { result: 'done', there: true, meet: link };
  // Google makes the link a moment later; an account without Meet never gets one.
  return { result: said.conferenceData?.createRequest?.status?.statusCode === 'pending' ? 'retry' : 'done', there: true, meet: null };
}

/** Puts meetings into their people's calendars. Returns how many it went through. */
export async function runCalendar(db: Db, setup: GoogleSetup, key: Buffer, go: typeof fetch = fetch): Promise<number> {
  const taken = Date.now();
  const { rows } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from calendar_claim(10)`))) as unknown as { rows: Due[] };
  await Promise.all(rows.map(async (d) => {
    const still = async () => ((await asJobRunner(db, (tx) => tx.execute(sql`select calendar_still(${d.booking_id}::uuid, ${d.account_id}::uuid, ${d.lease}, ${d.wanted}) as ok`))) as unknown as { rows: { ok: boolean }[] }).rows[0]!.ok;
    const r = await writeEvent(setup, key, d, go, taken, still).catch(async (err: unknown) => {
      if (err instanceof GoogleRefused) await asJobRunner(db, (tx) => tx.execute(sql`select google_refused(${d.account_id}::uuid, ${d.refresh_token})`));
      return { result: 'retry' as const, there: d.there, meet: null };
    });
    await asJobRunner(db, (tx) => tx.execute(sql`select calendar_done(${d.booking_id}::uuid, ${d.account_id}::uuid, ${d.lease}, ${r.result}, ${r.there}, ${r.meet})`));
  }));
  return rows.length + (await clearCalendars(db, setup, key, go));
}

/** Takes meetings out of calendars that were disconnected while something still had to come out. */
async function clearCalendars(db: Db, setup: GoogleSetup, key: Buffer, go: typeof fetch): Promise<number> {
  const { rows } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from calendar_leftover_claim(10)`))) as unknown as { rows: Pick<Due, 'booking_id' | 'account_id' | 'workspace_id' | 'user_id' | 'refresh_token' | 'lease'>[] };
  await Promise.all(rows.map(async (l) => {
    const still = async () => ((await asJobRunner(db, (tx) => tx.execute(sql`select calendar_leftover_still(${l.booking_id}::uuid, ${l.account_id}::uuid, ${l.lease}) as ok`))) as unknown as { rows: { ok: boolean }[] }).rows[0]!.ok;
    const result = await removeEvent(setup, key, l, false, go, still).then((gone) => (gone ? 'done' : 'retry'), (err: unknown) => (err instanceof GoogleRefused ? 'refused' : 'retry'));
    await asJobRunner(db, (tx) => tx.execute(sql`select calendar_leftover_done(${l.booking_id}::uuid, ${l.account_id}::uuid, ${l.lease}, ${result})`));
  }));
  return rows.length;
}
