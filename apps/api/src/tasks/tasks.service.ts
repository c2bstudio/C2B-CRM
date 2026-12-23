import { ConflictException, HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, inArray, isNull, notifications, sql, tasks, withTenant, type Db, type SQL, type Tx } from '@c2b/db';
import type { CreateTaskInput, ListTasksQuery, Notification, NotificationList, ReadNotificationsInput, Task, TaskBucket, TaskCounts, TaskEntity, TaskPage, UpdateTaskInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { bodyHash, decodeCursor, encodeCursor, lockOwner } from '../paging.js';

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Task not found' } });
const recordNotFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Record not found' } });
const idTaken = () => new ConflictException({ error: { code: 'id_taken', message: 'Use a new id for this task' } });

/** Each record type a task can be about: its table, the column holding its name and the task's own column for it. */
const LINKS = {
  contact: { table: 'contacts', label: 'name', column: 'contact_id', key: 'contactId' },
  company: { table: 'companies', label: 'name', column: 'company_id', key: 'companyId' },
  lead: { table: 'leads', label: 'name', column: 'lead_id', key: 'leadId' },
  deal: { table: 'deals', label: 'title', column: 'deal_id', key: 'dealId' },
  project: { table: 'projects', label: 'name', column: 'project_id', key: 'projectId' },
  quote: { table: 'quotes', label: 'title', column: 'quote_id', key: 'quoteId' },
  invoice: { table: 'invoices', label: 'title', column: 'invoice_id', key: 'invoiceId' },
} as const satisfies Record<TaskEntity, { table: string; label: string; column: string; key: string }>;

/** The live record a task points at; a deleted one shows as none. */
const linkedRecord = sql.join((Object.entries(LINKS) as [TaskEntity, (typeof LINKS)[TaskEntity]][]).map(([entity, l]) =>
  sql`select ${entity}::text as entity, r.id, r.${sql.identifier(l.label)}::text as name from ${sql.identifier(l.table)} r
    where r.id = t.${sql.identifier(l.column)} and r.deleted_at is null`), sql` union all `);

/** The reader's time zone: their own, or else the workspace's. */
const zoneOf = (userId: string) => sql`select known_time_zone(coalesce(u.timezone, w.timezone)) as zone
  from workspaces w left join users u on u.id = ${userId} where w.id = app_workspace_id()`;

/** What open tasks sort by: a whole-day task comes after that day's timed ones, one without a day last. */
const dueKey = sql`coalesce(t.due_at, (t.due_on + time '23:59:59.999999') at time zone me.zone, timestamptz '9999-12-31 00:00:00+00')`;
const localDay = sql`coalesce(t.due_on, (t.due_at at time zone me.zone)::date)`;
const today = sql`(now() at time zone me.zone)::date`;
const bucket = sql`case when t.done_at is not null then 'done' when ${localDay} is null then 'none'
  when t.due_at < now() or ${localDay} < ${today} then 'overdue' when ${localDay} = ${today} then 'today' else 'upcoming' end`;

interface Row { id: string; title: string; priority: Task['priority']; assignee_id: string | null; assignee_name: string | null;
  due_day: string | null; due_time: string | null; bucket: TaskBucket; link_entity: TaskEntity | null; link_id: string | null; link_name: string | null;
  done_at: string | Date | null; created_at: string | Date; revision: number; key_text: string }

interface NoticeRow { id: string; kind: string; task_id: string | null; lead_id: string | null; lead_name: string | null; conversation_id: string | null; chat_name: string | null; preview: string | null;
  booking_id: string | null; booking_name: string | null; starts_at: string | Date | null;
  read_at: string | Date | null; pushed_at: string | Date | null; created_at: string | Date }

const toTask = (r: Row): Task => ({
  id: r.id, title: r.title, priority: r.priority, assigneeId: r.assignee_id, assigneeName: r.assignee_name,
  dueOn: r.due_day, dueTime: r.due_time, bucket: r.bucket,
  link: r.link_entity ? { entity: r.link_entity, id: r.link_id!, name: r.link_name! } : null,
  doneAt: r.done_at && new Date(r.done_at).toISOString(), createdAt: new Date(r.created_at).toISOString(),
  revision: r.revision,
});

/** Tasks, their reminders' notifications, and every due time on the reader's own clock. */
@Injectable()
export class TasksService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  /** Open tasks soonest first, or done ones latest first, a page at a time. */
  async list(ctx: AuthContext, q: ListTasksQuery): Promise<TaskPage> {
    assertCan(ctx.role, 'tasks.read');
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    const done = q.status === 'done';
    const key = done ? sql`t.done_at` : dueKey;
    const where: SQL[] = [done ? sql`t.done_at is not null` : sql`t.done_at is null`];
    if (q.assignee === 'me') where.push(sql`t.assignee_id = ${ctx.userId}`);
    if (q.due === 'now') where.push(sql`${localDay} <= ${today}`);
    if (q.entity && q.recordId) where.push(sql`t.${sql.identifier(LINKS[q.entity].column)} = ${q.recordId}`);
    if (after) where.push(sql`(${key}, t.id) ${done ? sql`<` : sql`>`} (${after[0]}::timestamptz, ${after[1]}::uuid)`);
    const found = await this.inTenant(ctx, (tx) => this.read(tx, ctx.userId, sql.join(where, sql` and `), key,
      done ? sql`${key} desc, t.id desc` : sql`${key}, t.id`, q.limit + 1));
    const page = found.slice(0, q.limit);
    const last = page.at(-1);
    return { items: page.map(toTask), nextCursor: found.length > q.limit && last ? encodeCursor(last.key_text, last.id) : null };
  }

  /** How many of my open tasks are overdue, and how many more are due today. */
  async counts(ctx: AuthContext): Promise<TaskCounts> {
    assertCan(ctx.role, 'tasks.read');
    return this.inTenant(ctx, async (tx) => {
      const [row] = rows<TaskCounts>(await tx.execute(sql`with me as (${zoneOf(ctx.userId)}), b as (
          select ${bucket} as bucket from tasks t cross join me where t.assignee_id = ${ctx.userId} and t.done_at is null and t.deleted_at is null)
        select (count(*) filter (where bucket = 'overdue'))::int as overdue, (count(*) filter (where bucket = 'today'))::int as today from b`));
      return { overdue: row!.overdue, today: row!.today };
    });
  }

  /** Adds a task, for its creator unless it says otherwise; a retry with the same id returns the one already added. */
  async create(ctx: AuthContext, input: CreateTaskInput, meta: RequestMeta): Promise<{ task: Task; created: boolean }> {
    assertCan(ctx.role, 'tasks.write');
    const hash = bodyHash(input);
    const assigneeId = input.assigneeId === undefined ? ctx.userId : input.assigneeId;
    return this.inTenant(ctx, async (tx) => {
      const earlier = await this.earlier(tx, input.id, hash);
      if (earlier) return { task: await this.one(tx, ctx.userId, input.id), created: false };
      try {
        if (assigneeId) await lockOwner(tx, assigneeId);
        if (input.entity && input.recordId) await this.lockRecord(tx, input.entity, input.recordId);
      } catch (err) {
        // The person or record may have gone right after a first send of this task was saved.
        if (err instanceof HttpException && await this.earlier(tx, input.id, hash)) return { task: await this.one(tx, ctx.userId, input.id), created: false };
        throw err;
      }
      const made = await tx.insert(tasks).values({
        id: input.id, workspaceId: ctx.workspaceId, title: input.title, priority: input.priority, assigneeId, createHash: hash,
        ...(await this.due(tx, ctx.userId, input.dueOn ?? null, input.dueTime ?? null)),
        ...(input.entity && { [LINKS[input.entity].key]: input.recordId }),
      }).onConflictDoNothing({ target: tasks.id }).returning({ id: tasks.id });
      // Lost a race with the same request, or the id belongs to another workspace.
      if (!made.length && !(await this.earlier(tx, input.id, hash))) throw idTaken();
      if (made.length) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'task.created', meta, { type: 'task', id: input.id });
      return { task: await this.one(tx, ctx.userId, input.id), created: made.length > 0 };
    });
  }

  async update(ctx: AuthContext, id: string, input: UpdateTaskInput, meta: RequestMeta): Promise<Task> {
    assertCan(ctx.role, 'tasks.write');
    return this.inTenant(ctx, async (tx) => {
      // Before the task's own lock: removing a member takes theirs first, then clears their tasks.
      if (input.assigneeId) await lockOwner(tx, input.assigneeId);
      const [now] = await tx.select({ doneAt: tasks.doneAt, assigneeId: tasks.assigneeId, dueOn: tasks.dueOn, dueAt: tasks.dueAt, revision: tasks.revision }).from(tasks)
        .where(and(eq(tasks.id, id), isNull(tasks.deletedAt))).for('update');
      if (!now) throw notFound();
      const { expectedRevision, ...changes } = input;
      // Ticking off what is ticked off already: a retry, or someone was first. Nothing to change.
      if (Object.keys(changes).length === 1 && input.done === (now.doneAt !== null)) return this.one(tx, ctx.userId, id);
      if (expectedRevision !== now.revision) {
        throw new ConflictException({ error: { code: 'stale', message: 'Someone changed this task since you opened it', task: await this.one(tx, ctx.userId, id) } });
      }
      const due = input.dueOn === undefined ? null : await this.due(tx, ctx.userId, input.dueOn, input.dueTime ?? null);
      const rescheduled = due !== null && (due.dueOn !== now.dueOn || due.dueAt?.getTime() !== now.dueAt?.getTime());
      const reassigned = input.assigneeId !== undefined && input.assigneeId !== now.assigneeId;
      await tx.update(tasks).set({
        ...(input.title !== undefined && { title: input.title }),
        ...(input.priority !== undefined && { priority: input.priority }),
        ...(reassigned && { assigneeId: input.assigneeId }),
        ...(rescheduled && due),
        // Completing a done task again keeps when it was first done.
        ...(input.done !== undefined && { doneAt: input.done ? (now.doneAt ?? new Date()) : null }),
        // A new time or person has a reminder of its own to come.
        ...((rescheduled || reassigned) && { remindedAt: null }),
        revision: now.revision + 1,
        updatedAt: new Date(),
      }).where(eq(tasks.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId,
        input.done === undefined ? 'task.updated' : input.done ? 'task.completed' : 'task.reopened', meta, { type: 'task', id, diff: { fields: Object.keys(changes) } });
      return this.one(tx, ctx.userId, id);
    });
  }

  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'tasks.write');
    await this.inTenant(ctx, async (tx) => {
      const [gone] = await tx.update(tasks).set({ deletedAt: new Date() }).where(and(eq(tasks.id, id), isNull(tasks.deletedAt))).returning({ id: tasks.id });
      if (!gone) throw notFound();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'task.deleted', meta, { type: 'task', id });
    });
  }

  /** My 20 latest notifications, unread ones first so that reading those brings up the rest, and how many are unread. */
  async notifications(ctx: AuthContext, all: boolean): Promise<NotificationList> {
    assertCan(ctx.role, 'tasks.read');
    return this.inTenant(ctx, async (tx) => {
      // Left out: notices about something deleted since, or a task given to someone else or moved to another time.
      const mine = sql`from notifications n left join tasks t on t.id = n.task_id left join leads l on l.id = n.lead_id left join conversations c on c.id = n.conversation_id left join bookings b on b.id = n.booking_id
        where n.user_id = ${ctx.userId} and t.deleted_at is null and l.deleted_at is null
          and (t.id is null or (t.assignee_id = n.user_id and t.reminded_at is not null)) and (${all} or n.kind = 'task_due')`;
      const latest = rows<NoticeRow>(await tx.execute(sql`
        select n.id, n.kind, n.task_id, n.lead_id, l.name as lead_name, n.conversation_id, coalesce(c.name, c.phone) as chat_name, c.preview, n.booking_id, b.name as booking_name, b.starts_at, n.read_at, n.pushed_at, n.created_at
        ${mine} order by (n.read_at is null) desc, n.created_at desc, n.id desc limit 20`));
      const [count] = rows<{ unread: number; as_of: string }>(await tx.execute(sql`select count(*)::int as unread, to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as as_of ${mine} and n.read_at is null`));
      const [chats] = rows<{ n: number }>(await tx.execute(sql`select count(*)::int as n from (select from conversations c
        left join conversation_reads r on r.workspace_id = c.workspace_id and r.conversation_id = c.id and r.user_id = ${ctx.userId}
        where c.workspace_id = app_workspace_id() and (c.status = 'open' or (c.status = 'snoozed' and c.snoozed_until <= now())) and c.last_inbound_at > coalesce(r.read_at, '-infinity') limit 100) x`));
      const taskIds = latest.flatMap((n) => n.task_id ?? []);
      const about = new Map(taskIds.length ? (await this.read(tx, ctx.userId, inIds(taskIds), dueKey, sql`t.id`, taskIds.length)).map((r) => [r.id, toTask(r)]) : []);
      return {
        unread: count!.unread,
        chats: chats!.n,
        asOf: count!.as_of,
        items: latest.flatMap((n): Notification[] => {
          const base = { id: n.id, createdAt: new Date(n.created_at).toISOString(), readAt: n.read_at && new Date(n.read_at).toISOString(), pushedAt: n.pushed_at && new Date(n.pushed_at).toISOString() };
          if (n.lead_id) return [{ ...base, kind: 'lead_new' as const, lead: { id: n.lead_id, name: n.lead_name! } }];
          if (n.conversation_id) return [{ ...base, kind: 'message_new' as const, conversation: { id: n.conversation_id, name: n.chat_name, preview: n.preview ?? '' } }];
          if (n.booking_id) return [{ ...base, kind: n.kind as 'booking_new', booking: { id: n.booking_id, name: n.booking_name!, startsAt: new Date(n.starts_at!).toISOString() } }];
          if (n.kind === 'support_reply' || n.kind === 'google_broken' || n.kind === 'whatsapp_alert' || n.kind === 'campaign_paused' || n.kind === 'client_unpaid') return [{ ...base, kind: n.kind }];
          const task = about.get(n.task_id!);
          return task ? [{ ...base, kind: 'task_due' as const, task }] : [];
        }),
      };
    });
  }

  /** Marks some of my notifications read; ids that are not mine change nothing. */
  async markRead(ctx: AuthContext, { ids, asOf }: ReadNotificationsInput): Promise<void> {
    assertCan(ctx.role, 'tasks.read');
    await this.inTenant(ctx, async (tx) => {
      // A message that is being saved finishes first: it found the notice still open, and so made none of its own.
      await tx.execute(sql`select 1 from conversations c where c.id in (select n.conversation_id from notifications n
        where n.user_id = ${ctx.userId} and n.id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})) order by c.id for share`);
      await tx.update(notifications).set({ readAt: new Date() }).where(and(inArray(notifications.id, ids), eq(notifications.userId, ctx.userId), isNull(notifications.readAt),
        // One notice stands for all that is new in a chat, so also for what came after the list was shown.
        asOf ? sql`not exists (select from messages m where m.workspace_id = notifications.workspace_id and m.conversation_id = notifications.conversation_id and m.direction = 'in' and m.created_at > ${asOf}::timestamptz)` : undefined));
    });
  }

  private async read(tx: Tx, userId: string, where: SQL, key: SQL, order: SQL, limit: number): Promise<Row[]> {
    return rows<Row>(await tx.execute(sql`with me as (${zoneOf(userId)})
      select t.id, t.title, t.priority, t.assignee_id, u.name as assignee_name, ${localDay}::text as due_day,
        to_char(t.due_at at time zone me.zone, 'HH24:MI') as due_time, ${bucket} as bucket,
        link.entity as link_entity, link.id as link_id, link.name as link_name, t.done_at, t.created_at, t.revision,
        to_char(${key} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' as key_text
      from tasks t cross join me left join users u on u.id = t.assignee_id left join lateral (${linkedRecord}) link on true
      where t.deleted_at is null and ${where} order by ${order} limit ${limit}`));
  }

  private async one(tx: Tx, userId: string, id: string): Promise<Task> {
    const [row] = await this.read(tx, userId, sql`t.id = ${id}`, dueKey, sql`t.id`, 1);
    if (!row) throw notFound();
    return toTask(row);
  }

  /** True when this very request already made the task; a different or deleted one is a conflict. */
  private async earlier(tx: Tx, id: string, hash: Buffer): Promise<boolean> {
    const [had] = await tx.select({ createHash: tasks.createHash, deletedAt: tasks.deletedAt }).from(tasks).where(eq(tasks.id, id));
    if (!had) return false;
    if (had.deletedAt || !hash.equals(had.createHash)) throw idTaken();
    return true;
  }

  /** A day stays a day; a day and time become the moment the writer's own clock shows them. */
  private async due(tx: Tx, userId: string, day: string | null, time: string | null): Promise<{ dueOn: string | null; dueAt: Date | null }> {
    if (!day || !time) return { dueOn: day, dueAt: null };
    const [row] = rows<{ at: string | Date }>(await tx.execute(sql`select (${day}::date + ${time}::time) at time zone me.zone as at from (${zoneOf(userId)}) me`));
    return { dueOn: null, dueAt: new Date(row!.at) };
  }

  /** Held until the task is in, so its record cannot be deleted in between. */
  private async lockRecord(tx: Tx, entity: TaskEntity, id: string): Promise<void> {
    const [live] = rows<{ id: string }>(await tx.execute(sql`select r.id from ${sql.identifier(LINKS[entity].table)} r
      where r.id = ${id} and r.deleted_at is null for share`));
    if (!live) throw recordNotFound();
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}

const inIds = (ids: string[]) => sql`t.id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`;
