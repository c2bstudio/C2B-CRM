import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { bookingPages, bookings, eq, newId, plainName, sql, withTenant, withoutTenant, workspaces, type Db, type EmailContent, type Tx } from '@c2b/db';
import {
  intakeLeadInput,
  type Booking, type BookingList, type BookingPage, type BookingReceipt, type BookingTimes, type BookingTimesQuery, type CreateBookingPageInput, type ListBookingsQuery,
  type MakeBookingInput, type PublicBookingPage, type SetBookingStatusInput, type UpdateBookingPageInput,
} from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { limitBookingRead, limitBookingSend, limitForm } from '../auth/rate-limit.js';
import { subjectOf } from '../email/email.service.js';
import { MIN_FILL_MS, mac, openedAt, sameMac, signOpened } from '../forms/opened.js';
import { leadParts } from '../intake/intake.service.js';
import { bodyHash, decodeCursor, encodeCursor, lockOwner } from '../paging.js';
import { GoogleService } from '../google/google.service.js';
import { assertCan } from '../permissions.js';

const MAX_PAGES = 50;
const PAGE = 30;
/** What a visitor's page is signed for: a send after its questions or length changed is noticed. */
const openedFor = (page: Omit<PublicBookingPage, 'started'>) => `booking.${page.id}.${bodyHash([page.durationMin, page.questions]).toString('base64url')}`;
const WEEKDAYS: [number, number][][] = [1, 2, 3, 4, 5, 6, 7].map((d) => (d <= 5 ? [[600, 1080]] : []));

const notFound = (what: string) => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });
const closed = () => new NotFoundException({ error: { code: 'page_closed', message: 'This booking page is closed.' } });
const refused = (code: string, message: string) => new ConflictException({ error: { code, message } });
const idTaken = () => refused('id_taken', 'This was already booked with other details. Reload the page to book another time.');
const taken = () => refused('time_taken', 'That time was just taken. Pick another one.');

const pageColumns = sql`p.id, p.name, p.description, p.owner_id, u.name as owner_name, p.duration_min, p.buffer_min, p.notice_min, p.days_ahead, p.max_per_day,
  p.time_zone, p.hours, p.questions, p.location, p.revision, p.archived_at is not null as archived,
  (select count(*)::int from bookings b where b.workspace_id = p.workspace_id and b.page_id = p.id and b.status = 'booked' and b.starts_at > now()) as upcoming`;
interface PageRow {
  id: string; name: string; description: string | null; owner_id: string | null; owner_name: string | null; duration_min: number; buffer_min: number; notice_min: number;
  days_ahead: number; max_per_day: number | null; time_zone: string; hours: BookingPage['hours']; questions: BookingPage['questions']; location: string | null;
  revision: number; archived: boolean; upcoming: number;
}
const toPage = (r: PageRow): BookingPage => ({
  id: r.id, name: r.name, description: r.description, ownerId: r.owner_id, ownerName: r.owner_name, durationMin: r.duration_min, bufferMin: r.buffer_min, noticeMin: r.notice_min,
  daysAhead: r.days_ahead, maxPerDay: r.max_per_day, timeZone: r.time_zone, hours: r.hours, questions: r.questions, location: r.location, revision: r.revision, archived: r.archived, upcoming: r.upcoming,
});

interface BookingRow {
  id: string; page_name: string; starts_at: string | Date; ends_at: string | Date; status: Booking['status']; cancelled_by: Booking['cancelledBy']; name: string; email: string; phone: string | null;
  answers: Booking['answers']; time_zone: string; owner_name: string | null; contact_id: string | null; lead_id: string | null; revision: number; overlaps: boolean; key: string;
}
const toBooking = (r: BookingRow): Booking => ({
  id: r.id, pageName: r.page_name, startsAt: new Date(r.starts_at).toISOString(), endsAt: new Date(r.ends_at).toISOString(), status: r.status, cancelledBy: r.cancelled_by,
  name: r.name, email: r.email, phone: r.phone, answers: r.answers, timeZone: r.time_zone, ownerName: r.owner_name,
  overlaps: r.overlaps,
  link: r.contact_id ? { entity: 'contact', id: r.contact_id } : { entity: 'lead', id: r.lead_id! }, revision: r.revision,
});

/** Pages that offer someone's free times, and the meetings visitors book on them. */
@Injectable()
export class BookingsService {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CONFIG) private readonly config: Config, private readonly auth: AuthService, private readonly google: GoogleService) {}

  /** Open pages first, newest first. */
  async pages(ctx: AuthContext): Promise<BookingPage[]> {
    assertCan(ctx.role, 'bookings.read');
    return this.inTenant(ctx, async (tx) => rows<PageRow>(await tx.execute(sql`select ${pageColumns} from booking_pages p left join users u on u.id = p.owner_id
      order by p.archived_at is not null, p.created_at desc, p.id desc limit ${MAX_PAGES}`)).map(toPage));
  }

  async page(ctx: AuthContext, id: string): Promise<BookingPage> {
    assertCan(ctx.role, 'bookings.read');
    return this.inTenant(ctx, (tx) => this.readPage(tx, id));
  }

  /** Starts as half an hour with its maker, weekdays 10 to 6. A retry with the same id and name returns the page. */
  async createPage(ctx: AuthContext, { id, name }: CreateBookingPageInput, meta: RequestMeta): Promise<{ page: BookingPage; created: boolean }> {
    assertCan(ctx.role, 'booking_pages.manage');
    return this.inTenant(ctx, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('booking_pages:' || app_workspace_id()::text, 0))`);
      const hash = bodyHash({ name });
      const all = await tx.select({ id: bookingPages.id, hash: bookingPages.createHash }).from(bookingPages);
      const had = all.find((p) => p.id === id);
      if (had?.hash && hash.equals(had.hash)) return { page: await this.readPage(tx, id), created: false };
      if (!had && all.length >= MAX_PAGES) throw refused('too_many_pages', `At most ${MAX_PAGES} booking pages`);
      const [ws] = await tx.select({ timezone: workspaces.timezone }).from(workspaces).where(eq(workspaces.id, ctx.workspaceId));
      const [made] = had ? [] : await tx.insert(bookingPages)
        .values({ id, workspaceId: ctx.workspaceId, name, ownerId: ctx.userId, createdBy: ctx.userId, timeZone: ws!.timezone, hours: WEEKDAYS, createHash: hash }).onConflictDoNothing().returning({ id: bookingPages.id });
      if (!made) throw refused('id_taken', 'This id is already used');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'booking_page.created', meta, { type: 'booking_page', id });
      return { page: await this.readPage(tx, id), created: true };
    });
  }

  async updatePage(ctx: AuthContext, id: string, { expectedRevision, archived, ...input }: UpdateBookingPageInput, meta: RequestMeta): Promise<BookingPage> {
    assertCan(ctx.role, 'booking_pages.manage');
    return this.inTenant(ctx, async (tx) => {
      // The membership first, then the page: the order removing a person takes them in.
      if (input.ownerId) await lockOwner(tx, input.ownerId);
      const [current] = await tx.select({ revision: bookingPages.revision, archivedAt: bookingPages.archivedAt }).from(bookingPages).where(eq(bookingPages.id, id)).for('update');
      if (!current) throw notFound('Booking page');
      if (current.revision !== expectedRevision) throw refused('stale', 'Someone else changed this page. Reload to see it.');
      const set = {
        ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
        ...(archived !== undefined && archived !== (current.archivedAt !== null) && { archivedAt: archived ? new Date() : null }),
      };
      if (!Object.keys(set).length) return this.readPage(tx, id);
      await tx.update(bookingPages).set({ ...set, revision: sql`${bookingPages.revision} + 1` }).where(eq(bookingPages.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'booking_page.updated', meta, { type: 'booking_page', id, diff: { fields: Object.keys(set) } });
      return this.readPage(tx, id);
    });
  }

  /** What is still to come, soonest first, or what was, latest first. Cancelled ones are among what was. */
  async list(ctx: AuthContext, { when, cursor }: ListBookingsQuery): Promise<BookingList> {
    assertCan(ctx.role, 'bookings.read');
    const after = cursor ? decodeCursor(cursor) : null;
    const coming = when === 'upcoming';
    return this.inTenant(ctx, async (tx) => {
      const found = await this.readBookings(tx, sql`${coming ? sql`b.status = 'booked' and b.ends_at > now()` : sql`(b.status <> 'booked' or b.ends_at <= now())`}
        ${after ? sql`and (b.starts_at, b.id) ${coming ? sql`>` : sql`<`} (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        order by ${coming ? sql`b.starts_at, b.id` : sql`b.starts_at desc, b.id desc`} limit ${PAGE + 1}`);
      const last = found[PAGE - 1];
      return { items: found.slice(0, PAGE).map(toBooking), nextCursor: found.length > PAGE && last ? encodeCursor(last.key, last.id) : null };
    });
  }

  /** The team cancels a meeting to come, or marks one that began as missed. */
  async setStatus(ctx: AuthContext, id: string, { status, expectedRevision }: SetBookingStatusInput, meta: RequestMeta): Promise<Booking> {
    assertCan(ctx.role, 'bookings.write');
    return this.inTenant(ctx, async (tx) => {
      // Whose meeting it is before the meeting: the order removing them takes both in.
      await tx.execute(sql`select from memberships m where m.user_id = (select b.owner_id from bookings b where b.id = ${id}) and m.workspace_id = app_workspace_id() for key share`);
      const [b] = await tx.select().from(bookings).where(eq(bookings.id, id)).for('no key update'); // connecting a calendar points at it meanwhile
      if (!b) throw notFound('Meeting');
      if (b.status !== status) {
        if (b.revision !== expectedRevision) throw refused('stale', 'This meeting changed. Reload to see it.');
        const began = b.startsAt <= new Date();
        if (b.status !== 'booked' || (status === 'no_show') !== began) throw refused('wrong_state', status === 'no_show' ? 'Only a meeting that has started can be marked as missed.' : 'Only a meeting still to come can be cancelled.');
        await tx.update(bookings).set({ status, cancelledBy: status === 'cancelled' ? 'team' : null, revision: sql`${bookings.revision} + 1` }).where(eq(bookings.id, id));
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, status === 'cancelled' ? 'meeting.cancelled' : 'meeting.missed', meta,
          b.contactId ? { type: 'contact', id: b.contactId } : { type: 'lead', id: b.leadId! });
        if (status === 'cancelled') await this.tell(tx, id);
      }
      return toBooking((await this.readBookings(tx, sql`b.id = ${id}`))[0]!);
    });
  }

  /** What the visitor's page shows. */
  async open(id: string, ip: string): Promise<PublicBookingPage> {
    await limitBookingRead(ip);
    const { revision: _, ...page } = await this.stored(id);
    return { ...page, started: signOpened(this.config.SESSION_SECRET, openedFor(page)) };
  }

  async times(id: string, { from, to }: BookingTimesQuery, ip: string): Promise<BookingTimes> {
    await limitBookingRead(ip);
    await this.google.refreshBusy(id, 60);
    const found = await withoutTenant(this.db, async (tx) => rows<{ at: string | Date }>(await tx.execute(sql`select t.at from booking_times(${id}::uuid, ${from}::date, ${to}::date) t(at)`)));
    return { times: found.map((r) => new Date(r.at).toISOString()) };
  }

  async make(id: string, input: MakeBookingInput, meta: RequestMeta): Promise<BookingReceipt> {
    await limitBookingSend(meta.ip ?? 'unknown');
    // Before everything that may have changed since: the page, its questions, the time.
    const { started, homepage, attribution, ...content } = input;
    const hash = bodyHash({ page: id.toLowerCase(), ...content });
    const [known] = await withoutTenant(this.db, async (tx) => rows<{ said: string | null }>(await tx.execute(sql`select booking_known(${input.id}::uuid, ${hash}) as said`)));
    if (known?.said === 'ok') return this.receipt(input.id);
    if (known?.said) throw idTaken();
    const page = await this.stored(id);
    const opened = openedAt(this.config.SESSION_SECRET, openedFor(page), started);
    if (opened === null) throw new BadRequestException({ error: { code: 'form_stale', message: 'Reload the page and try again.' } });
    if (homepage || Date.now() - opened < MIN_FILL_MS) throw new BadRequestException({ error: { code: 'too_fast', message: 'Wait a moment, then try again.' } });
    if (input.answers.length !== page.questions.length) throw new BadRequestException({ error: { code: 'form_stale', message: 'The questions changed. Reload the page and try again.' } });
    const answers = page.questions.map((q, i) => ({ question: q.label, answer: input.answers[i]!.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\p{Cs}/gu, '').trim() }));
    const missing = page.questions.findIndex((q, i) => q.required && !answers[i]!.answer);
    if (missing >= 0) throw new BadRequestException({ error: { code: 'invalid_answer', message: `Answer “${page.questions[missing]!.label}”`, field: `q${missing}` } });
    await limitForm(page.id);

    const lead = intakeLeadInput.parse({ name: input.name, email: input.email, phone: input.phone, attribution });
    const { number, details, utm } = leadParts(lead);
    await this.google.refreshBusy(page.id, 15);
    const said = await withoutTenant(this.db, async (tx) => {
      const [r] = rows<{ said: string }>(await tx.execute(sql`
      select booking_make(${id}::uuid, ${input.id}::uuid, ${input.startsAt}::timestamptz, ${lead.name}, ${input.email}::citext, ${number}, ${JSON.stringify(answers.filter((a) => a.answer))}::jsonb,
        ${input.timeZone}, ${newId()}::uuid, ${newId()}::uuid, ${page.name}, ${JSON.stringify(utm)}::jsonb, ${JSON.stringify(details)}::jsonb, ${meta.ip ?? null}::inet, ${hash}, ${page.revision}) as said`));
      if (r!.said === 'ok') await this.tell(tx, input.id);
      return r!.said;
    });
    if (said === 'closed') throw closed();
    if (said === 'changed') throw new BadRequestException({ error: { code: 'form_stale', message: 'The page just changed. Reload it and try again.' } });
    if (said === 'taken') throw taken();
    if (said !== 'ok') throw idTaken();
    return this.receipt(input.id);
  }

  async see(id: string, token: string, ip: string): Promise<BookingReceipt> {
    await limitBookingRead(ip);
    this.check(id, token);
    return this.receipt(id);
  }

  /** Moves the meeting, or cancels it when startsAt is null. */
  async change(id: string, token: string, startsAt: string | null, meta: RequestMeta): Promise<BookingReceipt> {
    await limitBookingSend(meta.ip ?? 'unknown');
    this.check(id, token);
    if (startsAt) await this.google.refreshBusy((await this.receipt(id)).pageId, 15);
    const said = await withoutTenant(this.db, async (tx) => {
      const [r] = rows<{ said: string }>(await tx.execute(sql`select booking_change(${id}::uuid, ${startsAt}::timestamptz, ${meta.ip ?? null}::inet) as said`));
      if (r!.said === 'ok') await this.tell(tx, id);
      return r!.said;
    });
    if (said === 'not_found') throw notFound('Meeting');
    if (said === 'over') throw refused('over', 'This meeting is over or was cancelled, so it cannot be changed.');
    if (said === 'taken') throw taken();
    return this.receipt(id);
  }

  /** Emails the visitor about their meeting as it is now, and a reminder the day before. */
  private async tell(tx: Tx, id: string): Promise<void> {
    if (!this.config.EMAIL_FROM) return;
    const [found] = rows<{ b: Omit<BookingReceipt, 'token'> | null }>(await tx.execute(sql`select booking_open(${id}::uuid) as b`));
    const b = found?.b;
    if (!b || b.status === 'no_show') return;
    const when = new Intl.DateTimeFormat('en-IN', { dateStyle: 'full', timeStyle: 'short', timeZone: b.timeZone }).format(new Date(b.startsAt));
    const place = `${when} (${b.timeZone.replaceAll('_', ' ')})`;
    const [at] = rows<{ host: string | null }>(await tx.execute(sql`select booking_host(${id}::uuid) as host`));
    const origin = at?.host ? `https://${at.host}` : this.config.WEB_ORIGIN;
    const button = { label: 'Move or cancel', url: `${origin}/meeting/${id}#${this.token(id).toString('base64url')}` };
    const who = `${b.pageName} with ${b.host ? `${b.host}, ` : ''}${b.businessName}`;
    const lines = [`Hi ${plainName(b.name)},`, `${who}\n${place}`, ...(b.location ? [`Where: ${b.location}`] : b.meetSoon ? [`Where: online. The Google Meet link comes in an invitation from Google Calendar, and on the page below. If none comes, ask ${b.host ?? b.businessName} where to meet.`] : [])];
    const off = b.status === 'cancelled';
    const subject = off ? `Cancelled: ${b.pageName}` : `Your meeting: ${b.pageName}, ${when}`;
    const content: EmailContent = off
      ? { heading: 'Your meeting is cancelled', lines, note: 'You can book another time whenever it suits you.', button: { label: 'Book another time', url: `${origin}/f/meet/${b.pageId}` } }
      : { heading: 'Your meeting is booked', lines, button };
    // Written now and sent the day before: the place may be another one by then, so it is read from the page.
    const reminder: EmailContent = { heading: 'Your meeting is tomorrow', lines: [...lines.slice(0, 2), 'Open your meeting to see where it is, or to move or cancel it.'], button: { ...button, label: 'Open your meeting' } };
    await tx.execute(sql`select booking_email(${id}::uuid, ${subjectOf(subject)}, ${JSON.stringify(content)}::jsonb, ${subjectOf(`Reminder: ${b.pageName}, ${when}`)}, ${off ? null : JSON.stringify(reminder)}::jsonb)`);
  }

  private token(id: string): Buffer {
    return mac(this.config.SESSION_SECRET, `meeting.${id.toLowerCase()}`);
  }
  private check(id: string, token: string): void {
    if (!sameMac(this.token(id), token)) throw notFound('Meeting');
  }
  private async receipt(id: string): Promise<BookingReceipt> {
    const [found] = await withoutTenant(this.db, async (tx) => rows<{ b: Omit<BookingReceipt, 'token'> | null }>(await tx.execute(sql`select booking_open(${id}::uuid) as b`)));
    if (!found?.b) throw notFound('Meeting');
    return { ...found.b, startsAt: new Date(found.b.startsAt).toISOString(), endsAt: new Date(found.b.endsAt).toISOString(), token: this.token(id).toString('base64url') };
  }
  private async stored(id: string): Promise<Omit<PublicBookingPage, 'started'> & { revision: number }> {
    const [found] = await withoutTenant(this.db, async (tx) => rows<{ page: Omit<PublicBookingPage, 'started'> & { revision: number } | null }>(await tx.execute(sql`select public_booking_page(${id}::uuid) as page`)));
    if (!found?.page) throw closed();
    return found.page;
  }

  private async readPage(tx: Tx, id: string): Promise<BookingPage> {
    const [row] = rows<PageRow>(await tx.execute(sql`select ${pageColumns} from booking_pages p left join users u on u.id = p.owner_id where p.id = ${id}`));
    if (!row) throw notFound('Booking page');
    return toPage(row);
  }
  private async readBookings(tx: Tx, where: ReturnType<typeof sql>): Promise<BookingRow[]> {
    return rows<BookingRow>(await tx.execute(sql`select b.id, p.name as page_name, b.starts_at, b.ends_at, b.status, b.cancelled_by, b.name, b.email::text as email, b.phone, b.answers, b.time_zone,
        u.name as owner_name, b.contact_id, b.lead_id, b.revision,
        b.status = 'booked' and exists (select from bookings o where o.workspace_id = b.workspace_id and o.owner_id = b.owner_id and o.status = 'booked' and o.id <> b.id
          and o.starts_at < b.ends_at and o.starts_at > b.starts_at - interval '8 hours' and o.ends_at > b.starts_at) as overlaps, to_char(b.starts_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' as key
      from bookings b join booking_pages p on p.workspace_id = b.workspace_id and p.id = b.page_id left join users u on u.id = b.owner_id where ${where}`));
  }
  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
