import { eq, sql } from 'drizzle-orm';
import { beforeAll, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { memberships, workspaces } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Who is in a client's workspace after anything that can happen to someone, in any order. The rules are
// written down once more here, in plain steps, and every combination has to end the way they say.

const RANK = ['viewer', 'member', 'admin', 'owner'] as const;
type Role = (typeof RANK)[number];
/** letIn: whose they are. 'agency': let in with the agency; 'agencyInvited': by its invitation; 'client': the client's own. */
interface Place { inAgency: boolean; at: { role: Role; letIn: 'agency' | 'agencyInvited' | 'client' } | null }
const EVENTS = ['joins the agency', 'client invites', 'agency invites', 'client raises', 'agency raises', 'client lowers', 'client puts out', 'leaves the agency'] as const;
type Event = (typeof EVENTS)[number];

function rule(p: Place, e: Event, agencyIsOwner: boolean): Place {
  const { at, inAgency } = p;
  const up = at && RANK[Math.min(RANK.indexOf(at.role) + 1, 3)]!;
  switch (e) {
    case 'joins the agency': return { inAgency: true, at: at ?? (!inAgency && agencyIsOwner ? { role: 'admin', letIn: 'agency' } : null) };
    case 'client invites': return { inAgency, at: { role: !at || at.letIn === 'agency' ? 'member' : at.role, letIn: 'client' } };
    case 'agency invites': return !agencyIsOwner ? p : { inAgency, at: at ?? { role: 'admin', letIn: 'agencyInvited' } };
    case 'client raises': return {
      // Up to what the agency gave them (admin) is only getting it back.
      inAgency, at: at && (at.role === 'owner' ? at : { role: up!, letIn: at.letIn === 'agency' && inAgency && up !== 'owner' ? 'agency' : 'client' }),
    };
    case 'agency raises': return { inAgency, at: at && agencyIsOwner ? { ...at, role: up! } : at };
    case 'client lowers': return { inAgency, at: at && { ...at, role: 'viewer' } };
    case 'client puts out': return { inAgency, at: null };
    case 'leaves the agency': return !inAgency ? p : { inAgency: false, at: at && (at.letIn === 'agency' || (at.letIn === 'agencyInvited' && agencyIsOwner)) ? null : at };
  }
}

let db: Db;
let pg: PGlite;
let home: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let agencyId = '';
let client = '';
const as = <T>(workspaceId: string, actorId: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId, actorId }, fn);
const person = async () => { const id = newId(); await pg.query(`insert into users (id, email, name) values ($1, $2, 'P')`, [id, `${id}@s.test`]); return id; };

beforeAll(async () => {
  ({ db, pg } = await testDb());
  home = await seedWorkspaceWithOwner(db, 'Agency');
  agencyId = (await pg.query<{ agency_id: string }>(`select agency_id from workspaces where id = $1`, [home.workspaceId])).rows[0]!.agency_id;
  client = await person();
});

async function happens(e: Event, theirs: string, who: string, agencyIsOwner: boolean) {
  const giveRole = async (by: string, to: (r: Role) => Role) => {
    const { rows: [m] } = await pg.query<{ role: Role }>(`select role from memberships where workspace_id = $1 and user_id = $2`, [theirs, who]);
    if (m && to(m.role) !== m.role) await as(theirs, by, (tx) => tx.update(memberships).set({ role: to(m.role) }).where(eq(memberships.userId, who)));
  };
  const invite = async (by: string, role: Role) => {
    const token = newId();
    await as(theirs, by, (tx) => tx.execute(sql`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values (${newId()}, ${theirs}, ${`${who}@s.test`}, ${role}, ${token}, ${by}, now() + interval '1 day')`));
    await withoutTenant(db, (tx) => tx.execute(sql`select auth_accept_invitation(${token}, ${newId()})`), { actorId: who });
  };
  const next = (r: Role) => RANK[Math.min(RANK.indexOf(r) + 1, 3)]!;
  if (e === 'joins the agency') {
    await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member') on conflict do nothing`, [newId(), home.workspaceId, who]);
    await as(home.workspaceId, home.ownerId, (tx) => tx.execute(sql`select agency_add_person(${who}::uuid, 'admin')`));
  } else if (e === 'client invites') await invite(client, 'member');
  else if (e === 'agency invites') { if (agencyIsOwner) await invite(home.ownerId, 'admin'); }
  else if (e === 'client raises') await giveRole(client, next);
  else if (e === 'agency raises') { if (agencyIsOwner) await giveRole(home.ownerId, next); }
  else if (e === 'client lowers') await giveRole(client, () => 'viewer');
  else if (e === 'client puts out') await as(theirs, client, (tx) => tx.delete(memberships).where(eq(memberships.userId, who)));
  else await as(home.workspaceId, home.ownerId, (tx) => tx.execute(sql`select ok from agency_remove_person(${who}::uuid)`));
}

const orders = <E>(events: readonly E[], n: number): E[][] => (n === 0 ? [[]] : orders(events, n - 1).flatMap((o) => (o.length < n - 1 ? [o] : [o, ...events.map((e) => [...o, e])])));

/** What is noted on who is in: whose they are decides who can put them out later. */
const placeOf = async (theirs: string, who: string): Promise<Place> => {
  const { rows: [r] } = await pg.query<{ role: Role | null; from_agency: boolean; invited_by_agency: boolean; in_agency: boolean }>(`select m.role, m.from_agency, m.invited_by_agency, exists (select from agency_members a where a.agency_id = $3 and a.user_id = $2) as in_agency
    from (select 1) x left join memberships m on m.workspace_id = $1 and m.user_id = $2`, [theirs, who, agencyId]);
  return { inAgency: r!.in_agency, at: r!.role && { role: r!.role, letIn: r!.from_agency ? 'agency' : r!.invited_by_agency ? 'agencyInvited' : 'client' } };
};
const open = async () => {
  const theirs = newId();
  await as(theirs, home.ownerId, async (tx) => {
    await tx.insert(workspaces).values({ id: theirs, agencyId, name: 'Client', slug: theirs });
    await tx.insert(memberships).values({ id: newId(), workspaceId: theirs, userId: home.ownerId, role: 'owner' });
    await tx.execute(sql`select agency_fill_workspace()`);
  });
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'owner')`, [newId(), theirs, client]);
  return theirs;
};

it.each([true, false])('ends the way the rules say, whatever happens in whatever order (agency still an owner there: %s)', async (agencyIsOwner) => {
  const wrong: string[] = [];
  const theirs = await open();
  if (!agencyIsOwner) await as(theirs, client, (tx) => tx.update(memberships).set({ role: 'viewer' }).where(eq(memberships.userId, home.ownerId)));
  // Also from someone the agency has let in already: what goes wrong there takes one step more.
  const all = orders(EVENTS, Number(process.env.SCENARIO_DEPTH ?? 2));
  for (const order of [...all, ...all.map((o): Event[] => ['joins the agency', ...o])]) {
    const who = await person();
    let should: Place = { inAgency: false, at: null };
    for (const e of [...order, 'leaves the agency' as const]) {
      const logged = async () => Number((await pg.query<{ n: number }>(`select count(*)::int as n from audit_logs where workspace_id = $1 and entity_id = $2`, [theirs, who])).rows[0]!.n);
      const [was, before] = [should, await logged()];
      await happens(e, theirs, who, agencyIsOwner);
      should = rule(should, e, agencyIsOwner);
      const is = await placeOf(theirs, who);
      if (JSON.stringify(is) !== JSON.stringify(should)) wrong.push(`${order.join(', ')} [at: ${e}] is ${JSON.stringify(is)} should be ${JSON.stringify(should)}`);
      // What the agency does to who is in is in the client's own log.
      if ((e === 'joins the agency' || e === 'leaves the agency') && Boolean(was.at) !== Boolean(should.at) && (await logged()) === before) wrong.push(`${order.join(', ')} [at: ${e}] is not in the log`);
    }
    // Nothing left that lets them back in or keeps working for them, and nobody else moved.
    const { rows: [left] } = await pg.query<{ invites: number; owners: number; agency: string }>(`select (select count(*)::int from invitations i where i.workspace_id = $1 and i.accepted_at is null and not exists (select from memberships m where m.workspace_id = $1 and m.user_id = i.invited_by and m.role in ('owner', 'admin'))) as invites,
      (select count(*)::int from memberships m where m.workspace_id = $1 and m.role = 'owner' and m.user_id = $2) as owners, (select role from memberships m where m.workspace_id = $1 and m.user_id = $3) as agency`, [theirs, client, home.ownerId]);
    if (left!.invites || left!.owners !== 1 || left!.agency !== (agencyIsOwner ? 'owner' : 'viewer')) wrong.push(`${order.join(', ')} left ${JSON.stringify(left)}`);
    await pg.query(`delete from memberships where user_id = $1`, [who]);
  }
  expect(wrong).toEqual([]);
}, 600_000);

// An invitation is open for days, and anything can change before it is accepted.
const WHILE_OPEN = ['colleague invites', 'helper invites', 'invited one joins the agency', 'colleague joins the agency', 'colleague may no longer invite', 'helper leaves the agency', 'accepts'] as const;
it('lets in whom an open invitation was for, as its sender chose, whatever changes before it is accepted', async () => {
  const wrong: string[] = [];
  const theirs = await open();
  for (const order of orders(WHILE_OPEN, Number(process.env.SCENARIO_DEPTH ?? 2) + 1)) {
    // The client's colleague and the agency's helper are both admins there; who is the one invited.
    const [who, colleague, helper] = [await person(), await person(), await person()];
    const inHome = (id: string) => pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member') on conflict do nothing`, [newId(), home.workspaceId, id]);
    const join = async (id: string) => { await inHome(id); await as(home.workspaceId, home.ownerId, (tx) => tx.execute(sql`select agency_add_person(${id}::uuid, 'admin')`)); };
    const leave = (id: string) => as(home.workspaceId, home.ownerId, (tx) => tx.execute(sql`select ok from agency_remove_person(${id}::uuid)`));
    await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'admin')`, [newId(), theirs, colleague]);
    await join(helper);
    const tokens: Partial<Record<'colleague' | 'helper', string>> = {};
    // As the API sends one: in place of the one there is.
    const send = async (by: 'colleague' | 'helper') => {
      const token = newId();
      await as(theirs, by === 'helper' ? helper : colleague, async (tx) => {
        await tx.execute(sql`delete from invitations where email = ${`${who}@s.test`} and accepted_at is null`);
        await tx.execute(sql`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values (${newId()}, ${theirs}, ${`${who}@s.test`}, ${by === 'helper' ? 'admin' : 'member'}, ${token}, ${by === 'helper' ? helper : colleague}, now() + interval '1 day')`);
      });
      tokens[by] = token;
    };
    let should: Place = { inAgency: false, at: null };
    let inv: { by: 'colleague' | 'helper'; side: 'client' | 'agency'; role: Role } | null = null;
    const can = { colleague: true, helper: true };
    let colleagueInAgency = false;
    for (const e of [...order, 'leaves the agency' as const]) {
      if (e === 'colleague invites' || e === 'helper invites') {
        const by = e === 'helper invites' ? 'helper' : 'colleague';
        const side = by === 'helper' || colleagueInAgency ? 'agency' : 'client';
        const allowed: boolean = can[by] && !(side === 'agency' && inv?.side === 'client');
        if (should.at) continue; // the API says they are in already
        const sent = await send(by).then(() => true, () => false);
        if (sent !== allowed) wrong.push(`${order.join(', ')} [at: ${e}] sent: ${sent}`);
        if (allowed) inv = { by, side, role: by === 'helper' ? 'admin' : 'member' };
      } else if (e === 'accepts') {
        // Every link there ever was is tried: only the open one may work.
        for (const by of ['colleague', 'helper'] as const) {
          if (!tokens[by]) continue;
          await withoutTenant(db, (tx) => tx.execute(sql`select auth_accept_invitation(${tokens[by]!}, ${newId()})`), { actorId: who });
        }
        if (inv?.side === 'client') should = { ...should, at: { role: !should.at || should.at.letIn === 'agency' ? inv.role : should.at.role, letIn: 'client' } };
        else if (inv) should = { ...should, at: should.at ?? { role: inv.role, letIn: 'agencyInvited' } };
        inv = null;
      } else if (e === 'invited one joins the agency') {
        await join(who);
        should = rule(should, 'joins the agency', true);
      } else if (e === 'colleague joins the agency') {
        await join(colleague);
        colleagueInAgency = true;
      } else if (e === 'colleague may no longer invite') {
        await as(theirs, client, (tx) => tx.update(memberships).set({ role: 'member' }).where(eq(memberships.userId, colleague)));
        can.colleague = false;
        if (inv?.by === 'colleague') inv = null;
      } else if (e === 'helper leaves the agency') {
        await leave(helper);
        can.helper = false;
        if (inv?.by === 'helper') inv = null;
      } else {
        await leave(who);
        should = rule(should, 'leaves the agency', true);
      }
      const is = await placeOf(theirs, who);
      if (JSON.stringify(is) !== JSON.stringify(should)) wrong.push(`${order.join(', ')} [at: ${e}] is ${JSON.stringify(is)} should be ${JSON.stringify(should)}`);
      const { rows: [n] } = await pg.query<{ n: number }>(`select count(*)::int as n from invitations where workspace_id = $1 and email = $2 and accepted_at is null`, [theirs, `${who}@s.test`]);
      if (n!.n !== (inv ? 1 : 0)) wrong.push(`${order.join(', ')} [at: ${e}] ${n!.n} open`);
    }
    await pg.query(`delete from memberships where user_id = any($1)`, [[who, colleague, helper]]);
    await pg.query(`delete from agency_members where user_id = any($1)`, [[who, colleague, helper]]);
  }
  expect(wrong).toEqual([]);
}, 600_000);
