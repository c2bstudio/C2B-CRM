import { sql } from 'drizzle-orm';
import { plainName } from './email.js';
import { FilterError, segmentWhere, type SegmentWhereRules } from './filters.js';
import { newId } from './ids.js';
import { queueSms, smsFill, type SmsSetup } from './sms.js';
import { asJobRunner, withTenant, type Db, type Tx } from './tenant.js';
import { fillTemplate, queueWhatsapp } from './whatsapp.js';

// Sends campaigns (migration 0062). It works as the person who started one, a
// hundred people at a time: each batch is one transaction, which holds the
// campaign, queues the messages and moves the people on. A worker that dies
// half way leaves the batch as if it had never begun, so nobody gets a message twice.

const BATCH = 100;
/** No more are queued while this many wait. Those of a paused campaign do not count: they would hold up the others. */
const BACKLOG = 500;

/** campaignSteps in @c2b/schemas checks them before they are saved. */
export type CampaignStep = { waitDays: number } & (
  | { channel: 'email'; subject: string; body: string }
  | { channel: 'whatsapp' | 'sms'; templateId: string; params: string[] });
export type CampaignPause = 'wallet_empty' | 'wallet_capped' | 'segment' | 'channel' | 'sender' | 'confirm_email';
export interface CampaignSetup { email: boolean; sms: SmsSetup | null }

/** The campaign cannot go on until someone has looked. */
class Halt extends Error {
  constructor(readonly reason: CampaignPause) { super(reason); }
}
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;
const line = (text: string) => text.replace(/\s+/g, ' ').trim();

export interface CampaignPerson { name: string; company: string | null; business: string }
/** What stands for the person in a text. */
export const campaignFill = (text: string, p: CampaignPerson): string =>
  text.replace(/\{(name|first_name|company|business)\}/g, (_, k: string) => ({ name: plainName(p.name), first_name: plainName(p.name.trim().split(/\s+/)[0]!), company: plainName(p.company ?? ''), business: p.business })[k]!);

interface Campaign { id: string; status: string; revision: number; steps: CampaignStep[]; rules: SegmentWhereRules; segment_gone: boolean; business: string }
interface Person { id: string; contact_id: string; step: number; name: string | null; email: string | null; phone: string | null; company: string | null; gone: boolean }
interface Text { id: string; name: string; language: string; category: string; kind: string; body: string; footer: string | null; params: string[]; blanks: number; ready: boolean }
type Skip = 'no_address' | 'no_consent' | 'same_address' | 'blank' | 'bounced';
interface Sent { id: string; contact_id: string; step: number; address: string | null; skipped: Skip | null; email_id: string | null; message_id: string | null; sms_id: string | null }

/** Everyone in the segment now. */
async function begin(tx: Tx, c: Campaign): Promise<number> {
  if (c.segment_gone) throw new Halt('segment');
  const rules = () => segmentWhere(tx, c.rules).catch((err: unknown) => { throw err instanceof FilterError ? new Halt('segment') : err; });
  const where = await rules();
  const wait = c.steps[0]!.waitDays;
  const [r] = rows<{ n: number }>(await tx.execute(sql`with put as (
      insert into campaign_people (id, workspace_id, campaign_id, contact_id, due_at) select new_id(), "contacts"."workspace_id", ${c.id}::uuid, "contacts"."id", now() + make_interval(days => ${wait}::int)
        from contacts where "contacts"."deleted_at" is null and ${where} on conflict (workspace_id, campaign_id, contact_id) do nothing returning 1)
    select count(*)::int as n from put`));
  if (!r!.n) await rules(); // nobody, or a tag deleted just now
  await tx.execute(sql`update campaigns set status = 'running', started_at = now(), people = ${r!.n} where id = ${c.id}`);
  return r!.n + 1;
}

/** The next hundred people. Answers how many; 0 when there is nothing to do now. */
async function batch(tx: Tx, setup: CampaignSetup, workspaceId: string, actorId: string, campaignId: string, taken: number): Promise<{ n: number; halt: CampaignPause | null }> {
  // The person before the campaign, as removing them does.
  await tx.execute(sql`select member_lock(${actorId}::uuid)`);
  const [c] = rows<Campaign>(await tx.execute(sql`select c.id, c.status, c.revision, c.steps, s.rules, s.deleted_at is not null as segment_gone, w.name as business
    from campaigns c join segments s on s.workspace_id = c.workspace_id and s.id = c.segment_id join workspaces w on w.id = c.workspace_id where c.id = ${campaignId} for update of c`));
  // Someone who acted on it since it was taken (another day, another person who starts it) has the last word.
  if (!c || c.revision !== taken || (c.status !== 'scheduled' && c.status !== 'running')) return { n: 0, halt: null };
  const [me] = rows<{ role: string | null }>(await tx.execute(sql`select app_role() as role`));
  if (me?.role !== 'owner' && me?.role !== 'admin') throw new Halt('sender');
  if (c.status === 'scheduled') return { n: await begin(tx, c), halt: null };

  const due = rows<Person>(await tx.execute(sql`select p.id, p.contact_id, p.step, ct.name, lower(ct.email::text) as email, ct.phone, co.name as company, ct.deleted_at is not null as gone
    from campaign_people p join contacts ct on ct.workspace_id = p.workspace_id and ct.id = p.contact_id
      left join companies co on co.workspace_id = ct.workspace_id and co.id = ct.company_id and co.deleted_at is null
    where p.campaign_id = ${campaignId} and p.state = 'active' and p.due_at <= now() order by p.due_at, p.id limit ${BATCH} for update of p skip locked`));
  if (!due.length) {
    // While something of it still waits to go out, it can be paused and stopped.
    await tx.execute(sql`update campaigns c set status = 'done', finished_at = now(), revision = c.revision + 1 where c.id = ${campaignId}
      and not exists (select from campaign_people p where p.campaign_id = c.id and p.state = 'active')
      and not exists (select from campaign_sends s left join emails e on e.workspace_id = s.workspace_id and e.id = s.email_id left join messages m on m.workspace_id = s.workspace_id and m.id = s.message_id
        left join sms_messages x on x.workspace_id = s.workspace_id and x.id = s.sms_id where s.workspace_id = c.workspace_id and s.campaign_id = c.id and (e.status = 'pending' or m.delivery = 'queued' or x.status = 'queued'))`);
    return { n: 0, halt: null };
  }

  const used = [...new Set(due.map((p) => p.step))].map((i) => c.steps[i]!);
  const list = (all: (string | null)[]) => sql`(select jsonb_array_elements_text(${JSON.stringify([...new Set(all.filter((x) => x !== null))])}::jsonb))`;
  const stopped = new Map(rows<{ email: string; reason: string }>(await tx.execute(sql`select lower(email::text) as email, reason from email_suppressions where email::text in ${list(due.map((p) => p.email))} order by reason <> 'bounce'`)).map((r) => [r.email, r.reason]));
  const said = new Map(rows<{ channel: string; phone: string; state: 'in' | 'out' }>(await tx.execute(sql`select channel, phone, state from channel_consents where phone in ${list(due.map((p) => p.phone))}`)).map((r) => [`${r.channel}:${r.phone}`, r.state]));
  const had = new Set(rows<{ step: number; address: string }>(await tx.execute(sql`select step, address from campaign_sends where campaign_id = ${campaignId} and address in ${list(due.flatMap((p) => [p.email, p.phone]))}`)).map((r) => `${r.step}:${r.address}`));
  const texts = new Map<string, Text>();
  if (used.some((s) => s.channel === 'whatsapp')) {
    // No other number takes its place until these are written down: they are for this one.
    await tx.execute(sql`select whatsapp_hold()`);
    for (const t of rows<Text>(await tx.execute(sql`select t.id, t.name, t.language, t.category, t.body, t.footer, t.params, t.status = 'approved' and t.usable and not a.broken as ready
      from whatsapp_templates t join whatsapp_accounts a on a.workspace_id = t.workspace_id and a.id = t.account_id`))) texts.set(t.id, t);
  }
  if (used.some((s) => s.channel === 'sms')) {
    for (const t of rows<Text>(await tx.execute(sql`select t.id, t.kind, t.body, t.blanks, s.ready_at is not null as ready from sms_templates t join sms_senders s on s.workspace_id = t.workspace_id and s.id = t.sender_id`))) texts.set(t.id, t);
  }
  for (const s of used) {
    const t = s.channel === 'email' ? null : texts.get(s.templateId);
    if (s.channel === 'email' ? !setup.email : !t?.ready || (s.channel === 'sms' ? !setup.sms || t.blanks !== s.params.length : t.params.length !== s.params.length)) throw new Halt('channel');
  }

  const [waiting] = rows<{ n: number }>(await tx.execute(sql`select ((select count(*) from (select from emails where status = 'pending' and (kind = 'campaign') = true and campaign_state(workspace_id, id) is distinct from 'paused' limit ${BACKLOG}) x)
    + (select count(*) from (select from sms_messages where status = 'queued' and campaign_state(workspace_id, id) is distinct from 'paused' limit ${BACKLOG}) x) + (select count(*) from (select from messages where delivery = 'queued' and campaign_state(workspace_id, id) is distinct from 'paused' limit ${BACKLOG}) x))::int as n`));
  if (waiting!.n >= BACKLOG) return { n: 0, halt: null };

  let room = used.some((s) => s.channel === 'email') ? rows<{ n: number }>(await tx.execute(sql`select campaign_mail_room() as n`))[0]!.n : 0;

  const sends: Sent[] = [];
  const mails: { id: string; to_email: string; subject: string; content: object; about_id: string }[] = [];
  const moved: { id: string; step: number; state: string; hours: number }[] = [];
  let halt = null as CampaignPause | null;

  /** Queues one message. Answers why not, 'out' when they want no more, 'full' when today's emails are used up, or what it was. */
  const send = async (p: Person, s: CampaignStep): Promise<Skip | 'out' | 'full' | Partial<Sent>> => {
    const who = { name: p.name ?? '', company: p.company, business: c.business };
    const address = s.channel === 'email' ? p.email : p.phone;
    if (!address || (s.channel === 'sms' && !/^\+91[6-9]\d{9}$/.test(address))) return 'no_address';
    if (s.channel === 'email') {
      const stop = stopped.get(address);
      if (stop) return stop === 'bounce' ? 'bounced' : 'out';
    } else if (said.get(`${s.channel}:${address}`) === 'out') return 'out';
    if (had.has(`${p.step}:${address}`)) return 'same_address';
    const id = newId();
    if (s.channel === 'email') {
      const subject = line(campaignFill(s.subject, who)).slice(0, 200).trim();
      if (!subject) return 'blank';
      if (room <= 0) return 'full';
      room--;
      mails.push({ id, to_email: address, subject, content: { heading: subject, lines: campaignFill(s.body, who).split(/\n{2,}/) }, about_id: p.contact_id });
      return { address, email_id: id };
    }
    const t = texts.get(s.templateId)!;
    const params = s.params.map((x) => line(campaignFill(x, who)).slice(0, s.channel === 'sms' ? 40 : 500).trim());
    if (params.some((x) => !x)) return 'blank';
    if (s.channel === 'sms') {
      if (t.kind === 'promotional' && !said.has(`sms:${address}`)) return 'no_consent';
      const paid = await queueSms(tx, setup.sms!, { id, workspaceId, templateId: t.id, kind: t.kind, contactId: p.contact_id, leadId: null, authorId: actorId, phone: address, body: smsFill(t.body, params), params });
      if (paid !== 'ok') { halt = paid === 'capped' ? 'wallet_capped' : 'wallet_empty'; return {}; }
      return { address, sms_id: id };
    }
    const filled = t.params.map((name, i) => ({ name, text: params[i]! }));
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('whatsapp:' || ${workspaceId} || ${address}, 0))`);
    const [found] = rows<{ id: string; wrote: boolean }>(await tx.execute(sql`select id, last_inbound_at is not null as wrote from conversations where phone = ${address} for update`));
    if (!found?.wrote && !said.has(`whatsapp:${address}`)) return 'no_consent';
    // Closed, so that a big campaign does not bury the inbox. An answer opens it.
    await queueWhatsapp(tx, {
      found: found?.id ?? null, id: newId(), status: 'closed', assigneeId: null, messageId: id, workspaceId, authorId: actorId, phone: address, name: p.name, contactId: p.contact_id, leadId: null,
      template: { name: t.name, language: t.language, params: filled }, body: fillTemplate(t.body, filled) + (t.footer ? `\n\n${t.footer}` : ''),
    });
    return { address, message_id: id };
  };

  // Always in the order of the numbers: an incoming WhatsApp message takes the same lock.
  for (const p of due.sort((x, y) => ((x.phone ?? '') < (y.phone ?? '') ? -1 : 1))) {
    if (p.gone) { moved.push({ id: p.id, step: p.step, state: 'deleted', hours: 0 }); continue; }
    const done = await send(p, c.steps[p.step]!);
    if (halt) break;
    if (done === 'out') { moved.push({ id: p.id, step: p.step, state: 'opted_out', hours: 0 }); continue; }
    // Later, and out of the way of those behind them who need no email.
    if (done === 'full') { moved.push({ id: p.id, step: p.step, state: 'active', hours: 1 }); continue; }
    const skipped = typeof done === 'string' ? done : null;
    const what = typeof done === 'string' ? {} : done;
    if (what.address) had.add(`${p.step}:${what.address}`);
    sends.push({ id: newId(), contact_id: p.contact_id, step: p.step, address: null, email_id: null, message_id: null, sms_id: null, ...what, skipped });
    const next = c.steps[p.step + 1];
    moved.push({ id: p.id, step: p.step + 1, state: next ? 'active' : 'done', hours: (next?.waitDays ?? 0) * 24 });
  }
  if (mails.length) await tx.execute(sql`insert into emails (id, workspace_id, kind, to_email, subject, content, about_id, optional, created_by)
    select x.id, ${workspaceId}, 'campaign', x.to_email, x.subject, x.content, x.about_id, true, ${actorId} from jsonb_to_recordset(${JSON.stringify(mails)}::jsonb) as x(id uuid, to_email text, subject text, content jsonb, about_id uuid)`);
  if (sends.length) await tx.execute(sql`insert into campaign_sends (id, workspace_id, campaign_id, contact_id, step, address, skipped, email_id, message_id, sms_id)
    select x.id, ${workspaceId}, ${campaignId}, x.contact_id, x.step, x.address, x.skipped, x.email_id, x.message_id, x.sms_id
      from jsonb_to_recordset(${JSON.stringify(sends)}::jsonb) as x(id uuid, contact_id uuid, step int, address text, skipped text, email_id uuid, message_id uuid, sms_id uuid)`);
  if (moved.length) await tx.execute(sql`update campaign_people p set step = x.step, state = x.state, due_at = now() + make_interval(hours => x.hours)
    from jsonb_to_recordset(${JSON.stringify(moved)}::jsonb) as x(id uuid, step int, state text, hours int) where p.id = x.id`);
  return { n: moved.length, halt };
}

/** Takes one campaign with something to do, and works on it for a while. Answers how many people it dealt with. */
export async function runCampaigns(db: Db, setup: CampaignSetup, ms = 20_000): Promise<number> {
  const [claim] = rows<{ id: string; workspace_id: string; launched_by: string | null; revision: number; held: string }>(await asJobRunner(db, (tx) => tx.execute(sql`select * from campaign_claim()`)));
  if (!claim) return 0;
  const { id, workspace_id: workspaceId, launched_by: actorId } = claim;
  const until = Date.now() + ms;
  let total = 0;
  let halt: CampaignPause | null = null;
  while (Date.now() < until && !halt) {
    try {
      if (!actorId) throw new Halt('sender');
      const did = await withTenant(db, { workspaceId, actorId }, (tx) => batch(tx, setup, workspaceId, actorId, id, claim.revision));
      total += did.n;
      halt = did.halt;
      if (!did.n) break;
    } catch (err) {
      const code = (err as { cause?: { code?: string } }).cause?.code;
      if (err instanceof Halt) halt = err.reason;
      else if (code === 'CP002') halt = 'confirm_email';
      // Anything else is our fault: it shows in the log, and another try follows when the hold runs out.
      else throw err;
    }
  }
  await asJobRunner(db, async (tx) => {
    if (halt) await tx.execute(sql`select campaign_halt(${id}::uuid, ${halt}, ${claim.revision})`);
    // One that only waits for its messages to go out is looked at once a minute.
    await tx.execute(sql`select campaign_release(${id}::uuid, ${claim.held}, ${total ? 0 : 1}::int)`);
  });
  return total;
}
