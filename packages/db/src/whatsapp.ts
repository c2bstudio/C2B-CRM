import { randomInt, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { readBytes, readText } from './answer.js';
import { Disconnected, stillConnected, whileConnected, type Still } from './connected.js';
import { keepFiles, type KeptFile } from './mail.js';
import { oneLine, tidyText } from './mime.js';
import { openCredential } from './razorpay.js';
import { readStored, type StorageSetup } from './storage.js';
import { messages } from './schema.js';
import { metaSecrets } from './provider-token.js';
import { asJobRunner, type Db, type Tx } from './tenant.js';

/** WhatsApp through Meta's Cloud API: connecting a number, its templates, and messages both ways. */

const GRAPH = 'https://graph.facebook.com/v27.0';

export interface MetaSetup { appId: string; appSecret: string; configId: string; verifyToken: string }
/** Null, and WhatsApp off, until our app at Meta is set up. */
export function metaSetup(env: NodeJS.ProcessEnv = process.env): MetaSetup | null {
  const [appId, configId, verifyToken] = ['META_APP_ID', 'WHATSAPP_CONFIG_ID', 'WHATSAPP_VERIFY_TOKEN'].map((n) => env[n]?.trim() || null);
  const [appSecret] = metaSecrets(env);
  if (!appId) return null;
  if (!appSecret || !configId || !verifyToken) throw new Error('Invalid environment: META_APP_ID needs META_APP_SECRET, WHATSAPP_CONFIG_ID and WHATSAPP_VERIFY_TOKEN');
  return { appId, appSecret, configId, verifyToken };
}
/** What the worker needs. */
export interface WhatsappSetup { key: Buffer; storage: StorageSetup | null; go?: typeof fetch }
export const whatsappOwner = (accountId: string): string => `whatsapp.${accountId}`;

/** Meta no longer takes the token: the number must be connected again. */
export class MetaRefused extends Error {}
/** Not reachable, or too busy. `unsure`: it may have been carried out all the same. */
export class MetaTrouble extends Error {
  constructor(message: string, readonly unsure = false) { super(message); }
}
/** Meta said no, and why. */
export class MetaSaid extends Error {
  constructor(readonly code: number, message: string, readonly sub = 0) { super(message); }
}
/** Too much at once, or Meta's own trouble: the same request works later. */
const LATER = new Set([1, 2, 4, 80007, 130429, 131016, 131048, 131056, 133004]);

type Json = Record<string, unknown>;
/** `still`: what a worker does with a number someone connected stops when that is gone. Without it, for what a person asks for themself. */
async function graph(token: string, method: 'GET' | 'POST' | 'DELETE', path: string, body: object | FormData | undefined, go: typeof fetch, ms = 15_000, still?: Still): Promise<Json> {
  let res: Response;
  let text: string;
  try {
    const ask = async (gone?: AbortSignal) => {
      const res = await go(`${GRAPH}/${path}`, {
        method, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(ms), ...(gone ? [gone] : [])]), headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && !(body instanceof FormData) && { 'content-type': 'application/json' }) },
        ...(body && { body: body instanceof FormData ? body : JSON.stringify(body) }),
      });
      return [res, await readText(res)] as const;
    };
    [res, text] = await (still ? whileConnected(still, ask) : ask());
  } catch (err) {
    if (err instanceof Disconnected) throw err;
    throw new MetaTrouble('Meta could not be reached', true);
  }
  let said: Json;
  try { said = JSON.parse(text) as Json; } catch { throw new MetaTrouble(`Meta answered ${res.status}`, res.ok || res.status >= 500); }
  if (res.ok) return said;
  const e = (said.error ?? {}) as { code?: number; error_subcode?: number; message?: string; error_user_msg?: string; error_data?: { details?: string } };
  const code = Number(e.code) || 0;
  if (code === 190) throw new MetaRefused('Meta no longer takes this token');
  if (res.status === 429 || LATER.has(code)) {
    // 1 and 2 are "something went wrong": with a server error nobody knows how far it got.
    throw new MetaTrouble(`Meta answered ${code || res.status}`, res.status >= 500 && code <= 2);
  }
  if (res.status >= 500) throw new MetaTrouble(`Meta answered ${res.status}`, true);
  throw new MetaSaid(code, oneLine(e.error_user_msg ?? e.error_data?.details ?? e.message ?? `It answered ${res.status}`, 250), Number(e.error_subcode) || 0);
}

// Connecting --------------------------------------------------------------------------
const e164 = (v: unknown): string | null => {
  const digits = String(v ?? '').replace(/\D/g, '');
  return /^[1-9]\d{6,14}$/.test(digits) ? `+${digits}` : null;
};
interface NumberSaid { id?: string; display_phone_number?: string; verified_name?: string; quality_rating?: string }
const NUMBER_FIELDS = 'id,display_phone_number,verified_name,quality_rating';

export interface WhatsappGrant { token: string; pin: string; phone: string; name: string }
/** Trades the code of the sign-up window for a token, and gets the number ready. Null when the code or the number is not one we may use. `alone` is asked once they are known to be theirs, before anything is changed there. */
export async function whatsappConnect(setup: MetaSetup, code: string, wabaId: string, numberId: string, alone: () => Promise<boolean>, go: typeof fetch = fetch): Promise<WhatsappGrant | 'busy' | null> {
  let token: unknown;
  try {
    token = (await graph('', 'POST', 'oauth/access_token', { client_id: setup.appId, client_secret: setup.appSecret, grant_type: 'authorization_code', code }, go)).access_token;
  } catch (err) {
    if (err instanceof MetaSaid || err instanceof MetaRefused) return null;
    throw err;
  }
  if (typeof token !== 'string') return null;
  // The ids came from the browser: the token must really open them.
  const numbers = ((await graph(token, 'GET', `${wabaId}/phone_numbers?limit=100&fields=${NUMBER_FIELDS}`, undefined, go)).data ?? []) as NumberSaid[];
  const number = numbers.find((n) => n.id === numberId);
  const phone = e164(number?.display_phone_number);
  if (!number || !phone) return null;
  if (!(await alone())) return 'busy';
  await graph(token, 'POST', `${wabaId}/subscribed_apps`, {}, go);
  const pin = String(randomInt(1_000_000)).padStart(6, '0');
  const register = () => graph(token, 'POST', `${numberId}/register`, { messaging_product: 'whatsapp', pin }, go, 30_000);
  await register().catch(async (err: unknown) => {
    // It has a PIN already, from an earlier connection or another provider. Its owner may set a new one without the old.
    if (!(err instanceof MetaSaid && err.code === 133005)) throw err;
    await graph(token, 'POST', numberId, { pin }, go, 30_000);
    await register();
  });
  return { token, pin, phone, name: oneLine(number.verified_name ?? '', 200) || phone };
}
/** Stops Meta telling us about this account. Best effort: the token is gone from here either way. */
export async function whatsappForget(token: string, wabaId: string, go: typeof fetch = fetch): Promise<void> {
  await graph(token, 'DELETE', `${wabaId}/subscribed_apps`, undefined, go, 5000).catch(() => {});
}

// Templates ---------------------------------------------------------------------------
const BLANK = /\{\{\s*([A-Za-z0-9_]{1,60})\s*\}\}/g;
/** The blanks of a text, each once; numbered ones in the order of their numbers. */
export const templateParams = (body: string): string[] => {
  const names = [...new Set([...body.matchAll(BLANK)].map((m) => m[1]!))];
  return names.every((n) => /^\d+$/.test(n)) ? names.sort((x, y) => Number(x) - Number(y)) : names;
};
export const fillTemplate = (body: string, params: { name: string; text: string }[]): string => {
  const by = new Map(params.map((p) => [p.name, p.text]));
  return body.replace(BLANK, (all, name: string) => by.get(name) ?? all);
};

interface TemplateSaid { id?: string; name?: string; language?: string; category?: string; status?: string; rejected_reason?: string; components?: { type?: string; format?: string; text?: string; buttons?: object[] }[] }
const STATUS: Record<string, string> = { APPROVED: 'approved', REJECTED: 'rejected', PAUSED: 'paused', DISABLED: 'disabled', LIMIT_EXCEEDED: 'disabled' };
/** One of Meta's templates in our words; null for one we could not even show. */
function toTemplate(t: TemplateSaid) {
  const part = (type: string) => t.components?.find((c) => c.type?.toUpperCase() === type);
  const body = part('BODY')?.text;
  const [name, language, category] = [t.name ?? '', t.language ?? '', t.category?.toLowerCase() ?? ''];
  if (!body?.trim() || body.length > 2000 || !/^\d{1,30}$/.test(t.id ?? '') || !/^[a-z0-9_]{1,512}$/.test(name) || !/^[a-z]{2,3}(_[A-Z]{2,4})?$/.test(language) || !['marketing', 'utility', 'authentication'].includes(category)) return null;
  if (t.status === 'DELETED' || t.status === 'PENDING_DELETION') return null;
  const params = templateParams(body);
  const header = part('HEADER');
  const plain = (t.components ?? []).every((c) => ['HEADER', 'BODY', 'FOOTER', 'BUTTONS'].includes(c.type?.toUpperCase() ?? ''));
  const reason = t.rejected_reason && t.rejected_reason !== 'NONE' ? oneLine(t.rejected_reason.replaceAll('_', ' ').toLowerCase(), 300) : null;
  return {
    metaId: t.id, name, language, category, status: STATUS[t.status ?? ''] ?? 'pending', reason, body, footer: oneLine(part('FOOTER')?.text ?? '', 200) || null, params: params.slice(0, 20),
    usable: plain && category !== 'authentication' && params.length <= 20 && (!header || (header.format === 'TEXT' && !header.text?.includes('{{'))) && !JSON.stringify(part('BUTTONS')?.buttons ?? []).includes('{{'),
  };
}
export interface NewTemplate { name: string; language: string; category: 'marketing' | 'utility'; body: string; footer: string | null; examples: string[] }
/** Sends a template to Meta to be looked at. Answers what Meta calls it. */
export async function whatsappCreateTemplate(token: string, wabaId: string, t: NewTemplate, go: typeof fetch = fetch): Promise<{ metaId: string; status: string; category: string }> {
  const a = await graph(token, 'POST', `${wabaId}/message_templates`, {
    name: t.name, language: t.language, category: t.category.toUpperCase(),
    components: [{ type: 'BODY', text: t.body, ...(t.examples.length && { example: { body_text: [t.examples] } }) }, ...(t.footer ? [{ type: 'FOOTER', text: t.footer }] : [])],
  }, go, 30_000);
  if (!/^\d{1,30}$/.test(String(a.id))) throw new MetaTrouble('Meta answered something else', true);
  // Meta may put it in another category than was asked for.
  const category = String(a.category ?? '').toLowerCase();
  return { metaId: String(a.id), status: STATUS[String(a.status)] ?? 'pending', category: ['marketing', 'utility'].includes(category) ? category : t.category };
}
export async function whatsappDeleteTemplate(token: string, wabaId: string, metaId: string, name: string, go: typeof fetch = fetch): Promise<void> {
  await graph(token, 'DELETE', `${wabaId}/message_templates?${new URLSearchParams({ hsm_id: metaId, name })}`, undefined, go);
}

/** A sign-in code, in an approved template of the category "Authentication" with a "Copy code" button. */
export async function whatsappSignInCode(token: string, numberId: string, template: string, to: string, code: string, go: typeof fetch = fetch): Promise<void> {
  const parameters = [{ type: 'text', text: code }];
  await graph(token, 'POST', `${numberId}/messages`, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: to.slice(1), type: 'template',
    template: { name: template, language: { code: 'en' }, components: [{ type: 'body', parameters }, { type: 'button', sub_type: 'url', index: '0', parameters }] },
  }, go, 8000);
}

/** Sealed with a server key we no longer have: as good as refused, only connecting again helps. */
function tokenOf(setup: WhatsappSetup, id: string, secret: Uint8Array): string {
  try { return (JSON.parse(openCredential(setup.key, whatsappOwner(id), secret)) as { token: string }).token; } catch { throw new MetaRefused('This token cannot be read any more'); }
}
const refused = (db: Db, id: string, secret: Uint8Array) => asJobRunner(db, (tx) => tx.execute(sql`select whatsapp_refused(${id}::uuid, ${secret})`));

/** For reading with a number: whether it is still the one we began with. `over` takes the note back that something is out. */
function reading(db: Db, id: string, secret: Uint8Array): { still: Still; over: () => Promise<unknown> } {
  const claim = randomUUID();
  return {
    still: async () => ((await asJobRunner(db, (tx) => tx.execute(sql`select whatsapp_asking(${id}::uuid, ${secret}, ${claim}::uuid) as ok`))) as unknown as { rows: { ok: boolean }[] }).rows[0]!.ok,
    over: () => asJobRunner(db, (tx) => tx.execute(sql`select whatsapp_asked(${id}::uuid, ${claim}::uuid)`)),
  };
}

/** Reads how the numbers and templates stand at Meta. Answers how many numbers. */
export async function syncWhatsapp(db: Db, setup: WhatsappSetup): Promise<number> {
  const go = setup.go ?? fetch;
  const { rows } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from whatsapp_sync_claim(5)`))) as unknown as { rows: { id: string; waba_id: string; number_id: string; secret: Uint8Array; lease: number }[] };
  let fault: unknown;
  for (const a of rows) {
    const { still, over } = reading(db, a.id, a.secret);
    try {
      const token = tokenOf(setup, a.id, a.secret);
      // Someone who disconnected another number of this account at the wrong moment has switched its news off.
      await graph(token, 'POST', `${a.waba_id}/subscribed_apps`, {}, go, undefined, still);
      const number = (await graph(token, 'GET', `${a.number_id}?fields=${NUMBER_FIELDS}`, undefined, go, undefined, still)) as NumberSaid;
      const found: TemplateSaid[] = [];
      let after = '';
      // shortcut: the first 2,000 templates, raise when a client has more (Meta allows 6,000).
      for (let page = 0; page < 20; page++) {
        const list = (await graph(token, 'GET', `${a.waba_id}/message_templates?limit=100&fields=id,name,language,category,status,rejected_reason,components${after && `&after=${encodeURIComponent(after)}`}`, undefined, go, 30_000, still)) as { data?: TemplateSaid[]; paging?: { next?: string; cursors?: { after?: string } } };
        found.push(...(list.data ?? []));
        after = list.paging?.next ? list.paging.cursors?.after ?? '' : '';
        if (!after) break;
      }
      const quality = number.quality_rating?.toLowerCase() ?? '';
      const said = { phone: e164(number.display_phone_number), name: oneLine(number.verified_name ?? '', 200) || null, quality: ['green', 'yellow', 'red'].includes(quality) ? quality : null };
      const templates = new Map(found.map(toTemplate).filter((t) => t !== null).map((t) => [`${t.name}/${t.language}`, t]));
      await asJobRunner(db, (tx) => tx.execute(sql`select whatsapp_synced(${a.id}::uuid, ${a.lease}, ${JSON.stringify(said)}::jsonb, ${JSON.stringify([...templates.values()])}::jsonb)`));
    } catch (err) {
      if (err instanceof MetaRefused) await refused(db, a.id, a.secret);
      // Trouble at Meta: it is claimed again in ten minutes. Anything else is a fault of ours, to be seen in the log once the others are read.
      else if (!(err instanceof MetaTrouble || err instanceof MetaSaid || err instanceof Disconnected)) fault ??= err;
    } finally {
      await over();
    }
  }
  if (fault) throw fault;
  return rows.length;
}

// What Meta tells us ------------------------------------------------------------------
interface Incoming {
  id: string; from?: string; timestamp?: string; type?: string; text?: { body?: string }; button?: { text?: string }; reaction?: { emoji?: string }; interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
  image?: Media; document?: Media; audio?: Media; video?: Media; sticker?: Media; location?: { latitude?: number; longitude?: number; name?: string; address?: string };
  contacts?: { name?: { formatted_name?: string }; phones?: { phone?: string }[] }[];
}
interface Media { id?: string; mime_type?: string; caption?: string; filename?: string }
interface Status { id: string; status?: string; recipient_id?: string; biz_opaque_callback_data?: string; errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[] }
type Told = { message: Incoming; name: string | null; number?: string } | { status: Status };

interface Event { number: string; key: string; payload: Told; stop?: string; written?: number; ref?: string }
/** Takes a webhook apart: one event for each message and status, and the accounts to read again. `stop` is the phone of someone who says no in it, `written` when (seconds), `ref` our id of the message it is about. */
export function splitWebhook(body: unknown): { events: Event[]; wabas: string[] } {
  const events: Event[] = [];
  const wabas = new Set<string>();
  const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
  for (const entry of list<{ id?: unknown; changes?: unknown }>((body as { entry?: unknown } | null)?.entry)) {
    for (const change of list<{ field?: string; value?: Json }>(entry?.changes)) {
      if (change?.field !== 'messages') { if (/^\d{5,30}$/.test(String(entry.id))) wabas.add(String(entry.id)); continue; }
      const v = change.value ?? {};
      const number = String((v.metadata as { phone_number_id?: unknown } | undefined)?.phone_number_id ?? '');
      if (!/^\d{5,30}$/.test(number)) continue;
      const no = (says: boolean, phone?: string) => ({ stop: (says && e164(phone)) || undefined });
      const names = new Map(list<{ wa_id?: string; profile?: { name?: string } }>(v.contacts).map((c) => [c.wa_id, c.profile?.name ?? null]));
      for (const m of list<Incoming>(v.messages)) if (typeof m?.id === 'string' && m.id && m.id.length <= 250 && writtenAt(m)) events.push({ number, key: `m:${m.id}`, payload: { message: m, name: names.get(m.from) ?? null }, written: writtenAt(m)!, ...no(STOP.test(saidIn(m)), m.from) });
      for (const s of list<Status>(v.statuses)) if (typeof s?.id === 'string' && s.id && s.id.length <= 250) events.push({ number, key: `s:${s.id}:${String(s.status).slice(0, 20)}`, payload: { status: s }, ref: MARKER.exec(String(s.biz_opaque_callback_data ?? ''))?.[1], ...no(Number(s.errors?.[0]?.code) === 131050, s.recipient_id) });
    }
  }
  return { events, wabas: [...wabas] };
}

const STOP = /^(stop|stop all|stopall|unsubscribe|opt ?out|stop promotions)[.!]*$/i;
/** When it was written, in Meta's whole seconds. Null when it does not say: then nobody can tell whose it is. */
const writtenAt = (m: Incoming): number | null => { const s = Number(m.timestamp); return Number.isInteger(s) && s > 0 && s < 1e11 ? s : null; };
/** The words that may be a STOP or START. */
const saidIn = (m: Incoming): string => { const t = m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title; return typeof t === 'string' ? oneLine(t, 60) : ''; };
const START = /^(start|unstop|subscribe|opt ?in)[.!]*$/i;
const ENDING: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr', 'video/mp4': 'mp4', 'video/3gpp': '3gp' };
const MEDIA = { image: ['photo', 'Photo'], document: ['document', 'Document'], audio: ['voice-message', 'Voice message'], video: ['video', 'Video'], sticker: ['sticker', 'Sticker'] } as const;

/** Where Meta keeps files for five minutes. Nothing else is fetched with the token. */
const metaHost = (url: URL) => url.protocol === 'https:' && !url.port && /(^|\.)(fbsbx\.com|fbcdn\.net|facebook\.com|whatsapp\.net)$/.test(url.hostname);

async function readMessage(db: Db, setup: WhatsappSetup, workspaceId: string, m: Incoming, name: string | null, number: string | null): Promise<void> {
  const go = setup.go ?? fetch;
  const phone = e164(m.from);
  // shortcut: someone who hides their number (WhatsApp usernames) is skipped, keep Meta's user id when those are common.
  if (!phone) return;
  const external = `wa:${m.id}`;
  const { rows: [had] } = (await asJobRunner(db, (tx) => tx.execute(sql`select message_known(${workspaceId}::uuid, ${external}) as known`))) as unknown as { rows: { known: boolean }[] };
  if (had?.known) return;
  const kind = (Object.keys(MEDIA) as (keyof typeof MEDIA)[]).find((k) => m[k]);
  const media = kind && m[kind];
  let kept: KeptFile[] = [];
  let left: string[] = [];
  if (kind && media?.id && /^\d{1,30}$/.test(media.id)) {
    const { rows: [account] } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from whatsapp_token(${workspaceId}::uuid)`))) as unknown as { rows: { id: string; number_id: string; secret: Uint8Array }[] };
    // Without a number we may use, or with another than they wrote to, the words are kept and the file is named as lost.
    if (!account || (number && account.number_id !== number)) left = [media.filename ?? MEDIA[kind][1]];
    else {
      let token = '';
      const type = media.mime_type?.split(';')[0]!.trim() ?? '';
      let about: { url?: string; file_size?: number } = {};
      const { still, over } = reading(db, account.id, account.secret);
      try {
        token = tokenOf(setup, account.id, account.secret);
        about = await graph(token, 'GET', media.id, undefined, go, undefined, still);
        ({ kept, left } = await keepFiles(setup, workspaceId, external, [{
          name: media.filename ?? `${MEDIA[kind][0]}${ENDING[type] ? `.${ENDING[type]}` : ''}`, size: about.file_size ?? 0, type,
          read: async () => {
            const url = about.url && URL.canParse(about.url) ? new URL(about.url) : null;
            if (!url || !metaHost(url)) return Buffer.alloc(0);
            const body = await whileConnected(still, async (gone) => {
              const res = await go(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.any([AbortSignal.timeout(60_000), gone]), redirect: 'error' });
              if (!res.ok) throw new Error(`Meta answered ${res.status}`);
              return readBytes(res, 110_000_000); // Meta takes 100 MB at most
            });
            await stillConnected(still); // before a copy is kept
            return body;
          },
        }], still));
      } catch (err) {
        if (err instanceof MetaRefused) await refused(db, account.id, account.secret);
        // The number went meanwhile, as without one, or Meta no longer has the file.
        if (!(err instanceof Disconnected || err instanceof MetaSaid)) throw err;
        left = [media.filename ?? MEDIA[kind][1]];
      } finally {
        await over();
      }
    }
  }
  const l = m.location;
  const text = m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? media?.caption
    ?? (l && [`Location: ${[l.name, l.address].filter(Boolean).join(', ')}`.trim(), Number.isFinite(l.latitude) && Number.isFinite(l.longitude) && `https://maps.google.com/?q=${l.latitude},${l.longitude}`].filter(Boolean).join('\n'))
    ?? (m.contacts && `Contact: ${m.contacts.map((c) => [c.name?.formatted_name, ...(c.phones ?? []).map((p) => p.phone)].filter(Boolean).join(' ')).join('; ')}`)
    ?? (m.reaction && (m.reaction.emoji ? `Reacted with ${m.reaction.emoji}` : 'Took their reaction back'))
    ?? (kind ? MEDIA[kind][1] : '[A kind of message that WhatsApp does not pass on.]');
  const words = tidyText(text).trim() || (kind ? MEDIA[kind][1] : '[Empty message]');
  const said = saidIn(m);
  const row = {
    number, external, phone, name: name && oneLine(name, 100), body: left.length ? `${words}\n\n[Not kept: ${left.join(', ')}]` : words, at: new Date(writtenAt(m)! * 1000).toISOString(),
    word: STOP.test(said) ? 'stop' : START.test(said) ? 'start' : null, files: kept,
  };
  await asJobRunner(db, (tx) => tx.execute(sql`select whatsapp_in(${workspaceId}::uuid, ${JSON.stringify(row)}::jsonb)`));
}

/** Our id of a message, and which try it was. */
const MARKER = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d{1,9})$/i;
/** In words a person can act on. */
const WHY: Record<number, string> = {
  131026: 'This number is not on WhatsApp, or cannot get messages from businesses.', 131047: 'More than 24 hours passed since they last wrote. Send a template.', 131050: 'They asked WhatsApp not to get marketing from you.',
  130403: 'They blocked your number.', 131049: 'WhatsApp held this back, so that they do not get too much marketing. Try again another day.', 131042: 'Meta could not charge you. Check the payment method of your WhatsApp account at Meta.',
  132001: 'Meta does not know this template in this language any more.', 132015: 'Meta paused this template because of its quality.', 132016: 'Meta switched this template off because of its quality.', 368: 'Meta blocked your number for breaking its rules.', 131031: 'Meta locked your WhatsApp account.',
};
const why = (code: number, said: string) => WHY[code] ?? `WhatsApp did not take it: ${oneLine(said, 200)}`;

/** Reads what Meta told us. Answers how much there was. */
export async function readWhatsapp(db: Db, setup: WhatsappSetup): Promise<number> {
  const { rows } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from channel_event_claim('whatsapp', 20)`))) as unknown as { rows: { id: string; workspace_id: string; lease: number; payload: Told & { seq: number } }[] };
  // In the order they came: STOP and START in one go must not swap.
  rows.sort((x, y) => x.payload.seq - y.payload.seq);
  let fault: unknown;
  for (const e of rows) {
    try {
      if ('message' in e.payload) await readMessage(db, setup, e.workspace_id, e.payload.message, e.payload.name, e.payload.number ?? null);
      else {
        const s = e.payload.status;
        if (s.status && ['sent', 'delivered', 'read', 'failed'].includes(s.status)) {
          const code = Number(s.errors?.[0]?.code) || 0;
          const text = s.errors?.[0] && why(code, s.errors[0].error_data?.details ?? s.errors[0].message ?? s.errors[0].title ?? String(code));
          const [, marker = null, tried = null] = MARKER.exec(String(s.biz_opaque_callback_data ?? '')) ?? [];
          const { rows: [r] } = (await asJobRunner(db, (tx) => tx.execute(sql`select whatsapp_status(${e.workspace_id}::uuid, ${`wa:${s.id}`}, ${marker}::uuid, ${tried}::int, ${s.status}, ${text ?? null}, ${code === 131050}) as known`))) as unknown as { rows: { known: boolean }[] };
          // Told before our own sending was written down: once more in two minutes. After that it is not one of ours.
          if (!r?.known && e.lease < 2) continue;
        }
      }
      await asJobRunner(db, (tx) => tx.execute(sql`select channel_event_done(${e.id}::uuid, ${e.lease})`));
    } catch (err) {
      // It stays queued and is read again later. A fault of ours must show in the log, once the others are read.
      if (!(err instanceof MetaTrouble || err instanceof MetaRefused)) fault ??= err;
    }
  }
  if (fault) throw fault;
  return rows.length;
}

// Answers -----------------------------------------------------------------------------
interface Out {
  id: string; workspace_id: string; lease: number; body: string; template: { name: string; language: string; params: { name: string; text: string }[] } | null; phone: string; account_id: string | null; number_id: string; secret: Uint8Array;
  may: 'yes' | 'gone' | 'moved' | 'late' | 'stopped' | 'halted'; wanted: number; files: { id: string; copy: number; name: string; type: string; size: string | number }[];
}
interface Sent { result: 'sent' | 'retry' | 'failed'; external?: string; error?: string }
const MOVED = 'Another number was connected before this was sent.';
const MAY = { gone: 'The number is no longer connected.', moved: MOVED, late: WHY[131047]!, stopped: 'They asked not to get messages from you.', halted: 'Its campaign was stopped, or the contact was deleted or has another number now.' };

/** 'moved': another number was connected since. 'later': something that passes, such as a pause. */
type Sends = 'yes' | 'no' | 'moved' | 'later';

async function sendOne(setup: WhatsappSetup, m: Out, still: Still): Promise<Sent> {
  if (m.may !== 'yes') return { result: 'failed', error: MAY[m.may] };
  if (m.files.length !== m.wanted) return { result: 'failed', error: 'A file that goes with it was deleted.' };
  const go = setup.go ?? fetch;
  const token = tokenOf(setup, m.account_id!, m.secret);
  let content: Json = { type: 'text', text: { body: m.body, preview_url: true } };
  if (m.template) {
    const { name, language, params } = m.template;
    const parameters = params.map((p) => ({ type: 'text', text: p.text, ...(!/^\d+$/.test(p.name) && { parameter_name: p.name }) }));
    content = { type: 'template', template: { name, language: { code: language }, ...(parameters.length && { components: [{ type: 'body', parameters }] }) } };
  } else if (m.files[0]) {
    if (!setup.storage) return { result: 'retry', error: 'Files are not set up on this server.' };
    const f = m.files[0];
    const form = new FormData();
    form.set('messaging_product', 'whatsapp');
    form.set('type', f.type);
    form.set('file', new Blob([new Uint8Array(await readStored(setup.storage, m.workspace_id, f.id, f.copy, go))], { type: f.type }), f.name);
    let id: string;
    // Nothing has reached the person yet, so trouble here is safe to try again.
    try { id = String((await graph(token, 'POST', `${m.number_id}/media`, form, go, 90_000, still)).id); } catch (err) { if (err instanceof MetaTrouble) throw new MetaTrouble(err.message); throw err; }
    const image = ['image/jpeg', 'image/png'].includes(f.type) && Number(f.size) <= 5 * 1024 * 1024;
    content = image ? { type: 'image', image: { id, caption: m.body } } : { type: 'document', document: { id, caption: m.body, filename: f.name } };
  }
  const a = await graph(token, 'POST', `${m.number_id}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', to: m.phone.slice(1), biz_opaque_callback_data: `${m.id}:${m.lease}`, ...content }, go, 30_000, still);
  const id = (a.messages as { id?: string }[] | undefined)?.[0]?.id;
  if (!id) throw new MetaTrouble('Meta answered something else', true);
  return { result: 'sent', external: `wa:${id}` };
}

export interface NewWhatsapp {
  /** The conversation with this number, if there is one; else `id` is for a new one, with `status` and `assigneeId`. */
  found: string | null; id: string; status: 'pending' | 'closed'; assigneeId: string | null;
  messageId: string; workspaceId: string; authorId: string; phone: string; name: string | null; contactId: string | null; leadId: string | null;
  template: { name: string; language: string; params: { name: string; text: string }[] }; body: string;
  /** What was asked for, when it was made by a request. */
  createHash?: Buffer;
}
/** Writes down a message from a template; `sendWhatsapp` sends it. The caller holds the lock on the number. */
export async function queueWhatsapp(tx: Tx, m: NewWhatsapp): Promise<string> {
  const id = m.found ?? m.id;
  const preview = Array.from(m.body.replace(/\s+/g, ' ')).slice(0, 200).join('');
  // Named columns only: the role may not write the rest, not even as defaults.
  if (!m.found) await tx.execute(sql`insert into conversations (id, workspace_id, channel, phone, name, contact_id, lead_id, assignee_id, assigned_at, status, preview)
    values (${id}, ${m.workspaceId}, 'whatsapp', ${m.phone}, ${m.name ? m.name.slice(0, 100) : null}, ${m.contactId}, ${m.leadId}, ${m.assigneeId}, ${m.assigneeId ? sql`now()` : sql`null`}, ${m.status}, ${preview})`);
  await tx.insert(messages).values({ id: m.messageId, workspaceId: m.workspaceId, conversationId: id, direction: 'out', authorId: m.authorId, body: m.body, delivery: 'queued', template: m.template, createHash: m.createHash, createdAt: sql`clock_timestamp()` });
  if (m.found) await tx.execute(sql`update conversations set last_message_at = clock_timestamp(), preview = ${preview} where id = ${id}`);
  return id;
}

/** Sends the messages that wait. Answers how many it tried. */
export async function sendWhatsapp(db: Db, setup: WhatsappSetup): Promise<number> {
  const { rows } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from whatsapp_out_claim(10)`))) as unknown as { rows: Out[] };
  await Promise.all(rows.map(async (m) => {
    const sends = async (out = false) => ((await asJobRunner(db, (tx) => tx.execute(sql`select whatsapp_out_still(${m.id}::uuid, ${m.lease}, ${m.account_id}::uuid, ${m.number_id}, ${m.secret}, ${out}) as s`))) as unknown as { rows: { s: Sends }[] }).rows[0]!.s;
    let r = await sendOne(setup, m, async (out) => (await sends(out)) === 'yes').catch(async (err: unknown): Promise<Sent> => {
      if (err instanceof Disconnected) return { result: 'retry', error: 'Something changed while this was being sent.' }; // the next look says what
      if (err instanceof MetaRefused) { await refused(db, m.account_id!, m.secret); return { result: 'retry', error: 'Meta no longer lets us in. Connect the number again in Settings.' }; }
      if (err instanceof MetaSaid) return { result: 'failed', error: why(err.code, err.message) };
      // Never twice: when it may have gone, a person decides. If it did, Meta tells us and it turns to sent by itself.
      if (err instanceof MetaTrouble && err.unsure) return { result: 'failed', error: 'We do not know whether this was sent. Wait a minute before trying again.' };
      return { result: 'retry', error: 'WhatsApp could not be reached.' };
    });
    const now = r.result === 'retry' ? await sends() : 'yes';
    // It was written to go from the number before, so it does not go from the new one.
    if (now === 'moved') r = { result: 'failed', error: MOVED };
    if (now === 'later') return void await asJobRunner(db, (tx) => tx.execute(sql`select whatsapp_out_later(${m.id}::uuid, ${m.lease})`));
    await asJobRunner(db, (tx) => tx.execute(sql`select message_out_done(${m.id}::uuid, ${m.lease}, ${r.result}, ${r.external ?? null}, null, null, ${r.error ?? null})`));
  }));
  return rows.length;
}
