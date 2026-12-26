import { createServer } from 'node:net';
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { presignAws } from '../src/aws.js';
import { newId } from '../src/ids.js';
import { contacts, projects } from '../src/schema.js';
import { checkFiles, clamScan, downloadLink, FILE_KINDS, removeFiles, scannerSetup, storageSetup, uploadLink, type VirusScan } from '../src/storage.js';
import { asJobRunner, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0053 and the worker's checks: nothing opens before it was checked, and what is deleted leaves the bucket.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
let viewer = '';
let contact = '';
let project = '';
const storage = storageSetup({ S3_BUCKET: 'crm-files', S3_ENDPOINT: 'https://s3.test', S3_REGION: 'ap-south-1', S3_ACCESS_KEY_ID: 'AK', S3_SECRET_ACCESS_KEY: 'shh' })!;
const as = <T>(actorId: string, fn: Parameters<typeof withTenant<T>>[2], w = a) => withTenant(db, { workspaceId: w.workspaceId, actorId }, fn);
const rows = <T>(r: unknown) => (r as { rows: T[] }).rows;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')]);

/** The bucket: a map of names to bytes. */
const bucket = new Map<string, Buffer>();
let down = false;
const go = (async (input: URL, init: RequestInit) => {
  if (down) throw new TypeError('fetch failed');
  expect((init.headers as Record<string, string>).authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/ap-south-1\/s3\/aws4_request/);
  const key = input.pathname.replace('/crm-files/', '');
  if (init.method === 'PUT') { bucket.set(key, Buffer.from(init.body as Uint8Array)); return new Response(null); }
  if (init.method === 'DELETE') { bucket.delete(key); return new Response(null, { status: 204 }); }
  const had = bucket.get(key);
  return had ? new Response(new Uint8Array(had)) : new Response(null, { status: 404 });
}) as unknown as typeof fetch;

const insert = (who: string, over: { ws?: string; contact?: string | null; project?: string | null; by?: string; name?: string; visible?: boolean; type?: string; size?: number; id?: string } = {}) => {
  const id = over.id ?? newId();
  const w = over.ws ?? a.workspaceId;
  return as(who, (tx) => tx.execute(sql`insert into files (id, workspace_id, contact_id, project_id, name, content_type, size_bytes, client_visible, uploaded_by)
    values (${id}, ${w}, ${over.contact === undefined ? (over.project ? null : contact) : over.contact}, ${over.project ?? null}, ${over.name ?? 'a.png'}, ${over.type ?? 'image/png'}, ${over.size ?? PNG.length}, ${over.visible ?? false}, ${over.by ?? who})`)).then(() => id);
};
const say = (id: string, who = a.ownerId, w = a) => as(who, async (tx) => rows<{ ok: boolean }>(await tx.execute(sql`select file_uploaded(${id}::uuid) as ok`))[0]!.ok, w);
const state = async (id: string) => (await pg.query<{ status: string; blocked_for: string | null; attempts: number }>('select status, blocked_for, attempts from files where id = $1', [id])).rows[0];
async function refused(work: Promise<unknown>, pattern: RegExp) {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(`${err?.message} ${err?.cause?.message}`).toMatch(pattern);
}
async function upload(body: Buffer, over: Parameters<typeof insert>[1] = {}) {
  const id = await insert(a.ownerId, { size: body.length, ...over });
  bucket.set(`incoming/${a.workspaceId}/${id}`, body);
  await say(id);
  return id;
}

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  viewer = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'viewer@alpha.test', 'V')`, [viewer]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')`, [newId(), a.workspaceId, viewer]);
  [contact, project] = [newId(), newId()];
  await as(a.ownerId, async (tx) => {
    await tx.insert(contacts).values({ id: contact, workspaceId: a.workspaceId, name: 'Asha' });
    await tx.insert(projects).values({ id: project, workspaceId: a.workspaceId, name: 'Site', contactId: contact });
  });
});

it('signs links as the S3 documentation does', () => {
  const url = presignAws({ id: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }, 'us-east-1', 's3', 'GET', new URL('https://examplebucket.s3.amazonaws.com/test.txt'), 86400, {}, new Date('2013-05-24T00:00:00Z'));
  expect(new URL(url).searchParams.get('X-Amz-Signature')).toBe('aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
});

it('limits an upload link to one size and type, and always downloads', () => {
  const up = new URL(uploadLink(storage, a.workspaceId, contact, 'image/png', 12));
  expect(up.pathname).toBe(`/crm-files/incoming/${a.workspaceId}/${contact}`);
  expect([up.searchParams.get('X-Amz-SignedHeaders'), up.searchParams.get('X-Amz-Expires')]).toEqual(['content-length;content-type;host', '900']);
  const open = new URL(downloadLink(storage, a.workspaceId, contact, 3, 'ரசீது "1".pdf', 'application/pdf'));
  expect(open.pathname).toBe(`/crm-files/files/${a.workspaceId}/${contact}-3`);
  expect(open.searchParams.get('response-content-disposition')).toBe(`attachment; filename="_____ _1_.pdf"; filename*=UTF-8''${encodeURIComponent('ரசீது "1".pdf')}`);
  expect(open.searchParams.get('X-Amz-Expires')).toBe('60');
});

it('is off without a bucket, and refuses half a setup', () => {
  expect(storageSetup({})).toBeNull();
  expect(() => storageSetup({ S3_BUCKET: 'crm-files' })).toThrow(/S3_ENDPOINT/);
  expect(() => storageSetup({ S3_BUCKET: 'crm-files', S3_ENDPOINT: 'http://s3.test', S3_ACCESS_KEY_ID: 'a', S3_SECRET_ACCESS_KEY: 'b' })).toThrow(/https/);
  expect(scannerSetup({ NODE_ENV: 'development' })).toBeNull();
  expect(() => scannerSetup({ NODE_ENV: 'production' })).toThrow(/CLAMAV_HOST/);
});

it('knows each kind of file by its bytes', () => {
  const zipOf = (...names: string[]) => Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from(names.join(' '))]);
  const word = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const sheet = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const good: [string, Buffer][] = [['application/pdf', Buffer.from('%PDF-1.7')], ['image/png', PNG], ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0])], ['image/gif', Buffer.from('GIF89a')], ['image/webp', Buffer.from('RIFF1234WEBP')],
    [word, zipOf('[Content_Types].xml', 'word/document.xml')], [sheet, zipOf('[Content_Types].xml', 'xl/workbook.xml')], ['application/zip', zipOf('x')], ['text/plain', Buffer.from('வணக்கம்')], ['text/csv', Buffer.from('a,b\n1,2')]];
  for (const [type, body] of good) expect(FILE_KINDS[type]!(body), type).toBe(true);
  const exe = Buffer.from('MZ\u0090\u0000\u0003');
  for (const type of Object.keys(FILE_KINDS)) expect(FILE_KINDS[type]!(exe), type).toBe(false);
  expect(FILE_KINDS[word]!(zipOf('[Content_Types].xml', 'xl/workbook.xml'))).toBe(false);
  for (const page of ['<!DOCTYPE html>', ' <script>', '\ufeff<svg onload=x>']) expect(FILE_KINDS['text/plain']!(Buffer.from(page))).toBe(false);
});

describe('the table', () => {
  it('takes files from the team only, on their own records', async () => {
    await refused(insert(viewer), /row-level security/);
    await refused(insert(a.ownerId, { by: viewer }), /row-level security/);
    await refused(insert(a.ownerId, { ws: b.workspaceId }), /row-level security/);
    await refused(as(b.ownerId, (tx) => tx.execute(sql`insert into files (id, workspace_id, contact_id, name, content_type, size_bytes, uploaded_by) values (${newId()}, ${b.workspaceId}, ${contact}, 'a.png', 'image/png', 5, ${b.ownerId})`), b), /fk_files_contact/);
    await refused(insert(a.ownerId, { project }).then(() => insert(a.ownerId, { contact, project })), /ck_files_record/);
    await refused(insert(a.ownerId, { visible: true }), /ck_files_client/);
    await refused(insert(a.ownerId, { name: '../a.png' }), /files_name_check/);
    await refused(insert(a.ownerId, { name: ' ' }), /files_name_check/);
    await refused(insert(a.ownerId, { size: 26214401 }), /files_size_bytes_check/);
    await refused(insert(a.ownerId, { size: 0 }), /files_size_bytes_check/);
    await refused(insert(a.ownerId, { type: 'ab' }), /files_content_type_check/);
    const one = await insert(a.ownerId);
    for (const [set, rule] of [['deleted_at = now()', 'ck_files_name'], ['name = null', 'ck_files_name'], ["status = 'blocked'", 'ck_files_blocked'], ["blocked_for = 'virus'", 'ck_files_blocked'], ["status = 'other'", 'files_status_check'],
      ["status = 'blocked', blocked_for = 'other'", 'files_blocked_for_check'], ['attempts = -1', 'files_attempts_check']] as const) await refused(pg.query(`update files set ${set} where id = $1`, [one]), new RegExp(rule));
    await refused(pg.query('insert into file_removals (file_id, workspace_id, attempts) values (gen_random_uuid(), $1, -1)', [a.workspaceId]), /file_removals_attempts_check/);
    await refused(pg.query('insert into file_removals (file_id, workspace_id, copies) values (gen_random_uuid(), $1, -1)', [a.workspaceId]), /file_removals_copies_check/);
    await pg.query('delete from files where id = $1', [one]);
    await refused(as(a.ownerId, (tx) => tx.execute(sql`update files set status = 'ready'`)), /permission denied/);
    await refused(as(a.ownerId, (tx) => tx.execute(sql`select * from file_removals`)), /permission denied/);
  });
  it('is not seen from another workspace, nor moved on by anyone but its uploader', async () => {
    const id = await insert(a.ownerId);
    expect(rows(await as(b.ownerId, (tx) => tx.execute(sql`select id from files`), b))).toEqual([]);
    expect([await say(id, b.ownerId, b), await say(id, viewer), await say(id), await say(id)]).toEqual([false, false, true, false]);
  });
});

describe('checking', () => {
  const clean: VirusScan = async () => null;
  beforeAll(() => pg.query(`update files set deleted_at = now(), name = null`));

  it('opens only what is whole, honest and clean', async () => {
    const [ok, fake, short, sick, never] = [await upload(PNG), await upload(Buffer.from('MZ not a picture')), await upload(PNG, { size: 99 }), await upload(Buffer.concat([PNG, Buffer.from('EICAR')])), await insert(a.ownerId)];
    await say(never);
    const seen: Buffer[] = [];
    const scan: VirusScan = async (body) => { seen.push(body); return body.includes('EICAR') ? 'Eicar-Test-Signature' : null; };
    while (await checkFiles(db, storage, scan, go));
    expect((await Promise.all([ok, fake, short, sick, never].map(state))).map((s) => [s!.status, s!.blocked_for])).toEqual([['ready', null], ['blocked', 'type'], ['blocked', 'size'], ['blocked', 'virus'], ['blocked', 'missing']]);
    expect(seen).toHaveLength(2);
    // Only the good one is where files are opened from, and incoming/ is empty.
    expect([...bucket.keys()]).toEqual([`files/${a.workspaceId}/${ok}-1`]);
    // A later upload with the same link changes nothing that opens.
    bucket.set(`incoming/${a.workspaceId}/${ok}`, Buffer.from('MZ swapped'));
    expect(await checkFiles(db, storage, scan, go)).toBe(0);
    expect(bucket.get(`files/${a.workspaceId}/${ok}-1`)).toEqual(PNG);
  });

  it('opens the copy of the try that passed, also when a slow one with other bytes comes last', async () => {
    bucket.clear();
    const id = await upload(PNG);
    const other = Buffer.concat([PNG.subarray(0, 8), Buffer.from('tser')]);
    const again = async (work: () => Promise<unknown>) => { await pg.query('update files set next_at = now() where id = $1', [id]); await work(); };
    // While the second try still reads the upload, the first one gives up its turn without taking it away.
    await checkFiles(db, storage, async () => { await again(() => asJobRunner(db, (tx) => tx.execute(sql`select * from file_claim(1)`))); return null; }, go);
    expect([...bucket.keys()]).toEqual([`incoming/${a.workspaceId}/${id}`]);
    // The third try reads one thing; the link is used again, and the fourth passes with another before the third stores its copy.
    await again(() => checkFiles(db, storage, async () => {
      bucket.set(`incoming/${a.workspaceId}/${id}`, other);
      await again(() => checkFiles(db, storage, clean, go));
      return null;
    }, go));
    expect(await state(id)).toMatchObject({ status: 'ready', attempts: 4 });
    expect([...bucket]).toEqual([[`files/${a.workspaceId}/${id}-4`, other]]);
    // A try that stopped right after storing its copy: the next one takes it away.
    const left = await upload(PNG);
    await asJobRunner(db, (tx) => tx.execute(sql`select * from file_claim(1)`));
    bucket.set(`files/${a.workspaceId}/${left}-1`, PNG);
    await pg.query('update files set next_at = now() where id = $1', [left]);
    await checkFiles(db, storage, clean, go);
    expect([...bucket.keys()]).toEqual([`files/${a.workspaceId}/${id}-4`, `files/${a.workspaceId}/${left}-2`]);
  });

  it('stores nothing after its turn, and blocks a file that stopped eight workers', async () => {
    bucket.clear();
    const id = await upload(PNG);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const stored: string[] = [];
    try {
      await checkFiles(db, storage, async () => { vi.setSystemTime(Date.now() + 5 * 60_000 + 1); return null; },
        (async (url: URL, init: Parameters<typeof go>[1]) => { if (init!.method === 'PUT') stored.push(url.pathname); return go(url, init); }) as typeof fetch);
    } finally {
      vi.useRealTimers();
    }
    expect([stored, (await state(id))!.status]).toEqual([[], 'checking']);
    await pg.query('update files set attempts = 8, next_at = now() where id = $1', [id]);
    expect(await checkFiles(db, storage, clean, go)).toBe(0);
    expect(await state(id)).toEqual({ status: 'blocked', blocked_for: 'unchecked', attempts: 8 });
  });

  it('waits when storage or the scanner is down, and gives up closed, not open', async () => {
    const id = await upload(PNG);
    down = true;
    await checkFiles(db, storage, clean, go);
    down = false;
    expect(await state(id)).toEqual({ status: 'checking', blocked_for: null, attempts: 1 });
    expect(await checkFiles(db, storage, clean, go)).toBe(0); // not yet
    for (let i = 0; i < 7; i++) {
      await pg.query('update files set next_at = now() where id = $1', [id]);
      await checkFiles(db, storage, async () => { throw new Error('no scanner'); }, go);
    }
    expect(await state(id)).toEqual({ status: 'blocked', blocked_for: 'unchecked', attempts: 8 });
  });

  it('gives a file to one worker at a time', async () => {
    const ids = [await upload(PNG), await upload(PNG)];
    const claim = () => asJobRunner(db, async (tx) => rows<{ id: string }>(await tx.execute(sql`select id from file_claim(1)`)).map((r) => r.id));
    expect([...(await claim()), ...(await claim())].sort()).toEqual(ids.sort());
    expect(await claim()).toEqual([]);
  });
});

it('refuses a packed upload unread, and removes a copy made after the file was deleted', async () => {
  bucket.clear();
  await pg.query('update files set deleted_at = now(), name = null where deleted_at is null');
  await pg.query('delete from file_removals');
  const packed = await upload(PNG);
  await checkFiles(db, storage, null, (async (url: URL, init: Parameters<typeof go>[1]) => {
    const res = await go(url, init);
    return init!.method === 'GET' ? new Response(await res.arrayBuffer() as ArrayBuffer, { headers: { 'content-encoding': 'gzip' } }) : res;
  }) as typeof fetch);
  expect(await state(packed)).toMatchObject({ status: 'blocked', blocked_for: 'type' });
  // More than was announced, by a store that does not say how much.
  const long = await upload(PNG);
  let sent = 0;
  await checkFiles(db, storage, null, (async (url: URL, init: Parameters<typeof go>[1]) => (init!.method === 'GET'
    ? new Response(new ReadableStream({ pull: (c) => { sent += 1; c.enqueue(new Uint8Array(1000)); } })) : go(url, init))) as typeof fetch);
  expect(await state(long)).toMatchObject({ status: 'blocked', blocked_for: 'size' });
  expect(sent).toBeLessThan(5);
  const id = await upload(PNG);
  await checkFiles(db, storage, async () => {
    await pg.query('update files set deleted_at = now(), name = null where id = $1', [id]);
    await removeFiles(db, storage, go);
    return null;
  }, go);
  expect(bucket.size).toBe(0); // the try takes back its own copy
  // Should it stop before that, the removal knows how many copies there may be.
  for (const n of [1, 2]) bucket.set(`files/${a.workspaceId}/${id}-${n}`, PNG);
  await asJobRunner(db, (tx) => tx.execute(sql`select file_checked(${id}::uuid, ${a.workspaceId}::uuid, 2, 'ready')`));
  await removeFiles(db, storage, go);
  expect(bucket.size).toBe(0);
});

it('keeps a removal that was queued while an earlier one was under way', async () => {
  bucket.clear();
  await pg.query('delete from file_removals');
  const id = await upload(PNG);
  await pg.query('update files set attempts = 1 where id = $1', [id]); // a worker had it
  await pg.query('update files set deleted_at = now(), name = null where id = $1', [id]);
  const copy = `files/${a.workspaceId}/${id}-1`;
  let late = 'ready';
  // The copy arrives after storage deleted the file and before we hear of it.
  const slow = (async (url: URL, init: Parameters<typeof go>[1]) => {
    const res = await go(url, init);
    if (late && url.pathname.endsWith(copy)) {
      bucket.set(copy, PNG);
      await asJobRunner(db, (tx) => tx.execute(sql`select file_checked(${id}::uuid, ${a.workspaceId}::uuid, 1, ${late})`));
      late = late === 'ready' ? 'retry' : '';
    }
    return res;
  }) as typeof fetch;
  for (const left of [1, 1, 0]) {
    await removeFiles(db, storage, slow);
    expect(bucket.size).toBe(left);
  }
  // A worker that stopped before it could say so left its copy: looked at once more after an hour.
  bucket.set(copy, PNG);
  expect(await removeFiles(db, storage, go)).toBe(0);
  await pg.query('alter table files disable trigger trg_files_erased');
  await pg.query('delete from files where id = $1', [id]);
  await pg.query('alter table files enable trigger trg_files_erased');
  await pg.query(`update file_removals set next_at = now(), created_at = now() - interval '61 minutes'`);
  expect([await removeFiles(db, storage, go), bucket.size]).toEqual([1, 0]);
  await pg.query('update file_removals set next_at = now()');
  expect(await removeFiles(db, storage, go)).toBe(0); // done
  // However late a removal arrives, no other file has this name.
  await refused(insert(a.ownerId, { id }), /used before/);
});

it('looks once more when a removal began in the first hour, however late it answers', async () => {
  bucket.clear();
  await pg.query('delete from file_removals');
  const id = await upload(PNG);
  await pg.query('update files set attempts = 1 where id = $1', [id]);
  await pg.query('update files set deleted_at = now(), name = null where id = $1', [id]);
  const copy = `files/${a.workspaceId}/${id}-1`;
  // The worker stands still for over an hour after its look, and meanwhile the check stores its copy without saying so.
  let still = true;
  await removeFiles(db, storage, (async (url: URL, init: Parameters<typeof go>[1]) => {
    const res = await go(url, init);
    if (still && url.pathname.endsWith(copy)) {
      still = false;
      bucket.set(copy, PNG);
      await pg.query(`update file_removals set created_at = created_at - interval '90 minutes', began_at = began_at - interval '90 minutes'`);
    }
    return res;
  }) as typeof fetch);
  expect(bucket.size).toBe(1);
  expect([await removeFiles(db, storage, go), bucket.size]).toEqual([1, 0]);
  await pg.query('update file_removals set next_at = now()');
  expect(await removeFiles(db, storage, go)).toBe(0);
});

it('speaks with ClamAV', async () => {
  let answer = '';
  let got: Buffer = Buffer.alloc(0);
  const server = createServer((s) => {
    let all: Buffer = Buffer.alloc(0);
    s.on('data', (d: Buffer) => {
      all = Buffer.concat([all, d]);
      if (!all.subarray(-4).equals(Buffer.alloc(4))) return;
      expect(all.subarray(0, 10).toString()).toBe('zINSTREAM\0');
      got = Buffer.alloc(0);
      for (let at = 10; ; ) {
        const n = all.readUInt32BE(at);
        if (!n) break;
        got = Buffer.concat([got, all.subarray(at + 4, at + 4 + n)]);
        at += 4 + n;
      }
      s.end(answer);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const scan = clamScan({ host: '127.0.0.1', port: (server.address() as { port: number }).port });
  const body = Buffer.alloc(150_000, 'x');
  answer = 'stream: OK\0';
  expect(await scan(body)).toBeNull();
  expect(got.equals(body)).toBe(true);
  answer = 'stream: Eicar-Test-Signature FOUND\0';
  expect(await scan(body)).toBe('Eicar-Test-Signature');
  for (const said of ['INSTREAM size limit exceeded. ERROR\0', '']) { answer = said; await expect(scan(body)).rejects.toThrow(/no answer/); }
  await new Promise((r) => server.close(r));
  await expect(scan(body)).rejects.toThrow();
});

it('takes a deleted file, and the files of an erased record, out of the bucket', async () => {
  bucket.clear();
  await pg.query('delete from file_removals');
  const lone = newId();
  await as(a.ownerId, (tx) => tx.insert(contacts).values({ id: lone, workspaceId: a.workspaceId, name: 'Gone' }));
  const one = await upload(PNG);
  await upload(PNG, { contact: lone });
  while (await checkFiles(db, storage, null, go));
  expect(bucket.size).toBe(2);
  await as(a.ownerId, (tx) => tx.execute(sql`update files set deleted_at = now(), name = null where id = ${one}`));
  await pg.query('delete from contacts where id = $1', [lone]);
  down = true;
  expect(await removeFiles(db, storage, go)).toBe(2);
  down = false;
  expect([bucket.size, await removeFiles(db, storage, go)]).toEqual([2, 0]); // tried again later
  await pg.query(`update file_removals set next_at = now(), created_at = now() - interval '61 minutes'`);
  expect(await removeFiles(db, storage, go)).toBe(2);
  expect(bucket.size).toBe(0);
  expect((await pg.query('select 1 from file_removals where done_at is null')).rows).toEqual([]);
});

it('forgets uploads that never finished', async () => {
  const id = await insert(a.ownerId);
  await pg.query(`update files set created_at = now() - interval '2 days' where id = $1`, [id]);
  await asJobRunner(db, (tx) => tx.execute(sql`select file_sweep()`));
  expect(await state(id)).toBeUndefined();
});

it('lets go of the files of a record a month after it was deleted, and hides what was shared from a project’s first client', async () => {
  const [who, job] = [newId(), newId()];
  await as(a.ownerId, async (tx) => {
    await tx.insert(contacts).values({ id: who, workspaceId: a.workspaceId, name: 'Passing' });
    await tx.insert(projects).values({ id: job, workspaceId: a.workspaceId, name: 'No client yet' });
  });
  const [theirs, shared] = [await insert(a.ownerId, { contact: who }), await insert(a.ownerId, { project: job, visible: true })];
  const gone = async (id: string) => (await pg.query<{ gone: boolean }>('select deleted_at is not null as gone from files where id = $1', [id])).rows[0]!.gone;
  const purge = () => asJobRunner(db, async (tx) => rows<{ n: number }>(await tx.execute(sql`select file_purge() as n`))[0]!.n);
  await pg.query(`update contacts set deleted_at = now() - interval '29 days' where id = $1`, [who]);
  expect([await purge(), await gone(theirs)]).toEqual([0, false]);
  await pg.query(`update contacts set deleted_at = now() - interval '31 days' where id = $1`, [who]);
  expect([await purge(), await gone(theirs), await gone(shared)]).toEqual([1, true, false]);
  expect((await pg.query('select 1 from file_removals where file_id = $1', [theirs])).rows).toHaveLength(1);
  await pg.query('update projects set contact_id = $1 where id = $2', [contact, job]);
  expect((await pg.query('select client_visible from files where id = $1', [shared])).rows).toEqual([{ client_visible: false }]);
});
