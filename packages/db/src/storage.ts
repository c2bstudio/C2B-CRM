import { connect } from 'node:net';
import { sql } from 'drizzle-orm';
import { readBytes } from './answer.js';
import { presignAws, signAws, type AwsKey } from './aws.js';
import { asJobRunner, type Db } from './tenant.js';

export interface StorageSetup {
  /** The service's https address, without the bucket: Amazon S3 or anything that speaks it, like Cloudflare R2. */
  endpoint: string;
  region: string; bucket: string; key: AwsKey;
}

/** Where files are kept, or null while storage is not set up. Half a setup stops the process. */
export function storageSetup(env: NodeJS.ProcessEnv = process.env): StorageSetup | null {
  const get = (name: string) => env[name]?.trim() || null;
  const bucket = get('S3_BUCKET');
  if (!bucket) return null;
  const [endpoint, id, secret] = [get('S3_ENDPOINT'), get('S3_ACCESS_KEY_ID'), get('S3_SECRET_ACCESS_KEY')];
  if (!endpoint || !id || !secret) throw new Error('Invalid environment: S3_BUCKET needs S3_ENDPOINT, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY');
  if (!/^https:\/\/[a-z0-9.-]+$/.test(endpoint) && !(env.NODE_ENV !== 'production' && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(endpoint))) throw new Error('Invalid environment: S3_ENDPOINT must be an https address without a path');
  if (!/^[a-z0-9.-]{3,63}$/.test(bucket)) throw new Error('Invalid environment: S3_BUCKET is not a bucket name');
  return { endpoint, region: get('S3_REGION') ?? 'auto', bucket, key: { id, secret } };
}

export interface ScannerSetup { host: string; port: number }
/** The ClamAV server that looks for viruses. Files are not opened to anyone without it, except on a developer's machine. */
export function scannerSetup(env: NodeJS.ProcessEnv = process.env): ScannerSetup | null {
  const host = env.CLAMAV_HOST?.trim();
  if (host) return { host, port: Number(env.CLAMAV_PORT?.trim() || 3310) };
  if (env.NODE_ENV === 'development' || env.NODE_ENV === 'test') return null;
  throw new Error('Invalid environment: S3_BUCKET needs CLAMAV_HOST');
}

const incomingUrl = (s: StorageSetup, workspaceId: string, fileId: string) => new URL(`${s.endpoint}/${s.bucket}/incoming/${workspaceId}/${fileId}`);
/** Each check stores a copy of its own; files.attempts of a ready file says which one is opened. */
const copyUrl = (s: StorageSetup, workspaceId: string, fileId: string, attempt: number) => new URL(`${s.endpoint}/${s.bucket}/files/${workspaceId}/${fileId}-${attempt}`);

/** The kinds of file taken. The bytes must agree: what a browser calls a file proves nothing. */
const starts = (b: Buffer, ...bytes: number[]) => bytes.every((x, i) => b[i] === x);
const zip = (b: Buffer) => starts(b, 0x50, 0x4b, 3, 4) || starts(b, 0x50, 0x4b, 5, 6);
/** An Office file is a zip whose own list names its main part. */
const office = (dir: string) => (b: Buffer) => zip(b) && b.includes('[Content_Types].xml') && b.includes(`${dir}/`);
const text = (b: Buffer) => {
  if (b.includes(0)) return false;
  // Not UTF-8 is fine (old spreadsheets write Windows letters); a page of markup is not text.
  return !/^\s*<(!doctype|html|script|svg|\?xml)/i.test(b.subarray(0, 1024).toString('latin1').replace(/^\u00ef\u00bb\u00bf/, ''));
};
const mp4 = (b: Buffer) => b.subarray(4, 8).toString('latin1') === 'ftyp';
const OFFICE = 'application/vnd.openxmlformats-officedocument.';
export const FILE_KINDS: Record<string, (b: Buffer) => boolean> = {
  'application/pdf': (b) => b.subarray(0, 1024).includes('%PDF-'),
  'image/png': (b) => starts(b, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
  'image/jpeg': (b) => starts(b, 0xff, 0xd8, 0xff),
  'image/gif': (b) => /^GIF8[79]a/.test(b.subarray(0, 6).toString('latin1')),
  'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  [`${OFFICE}wordprocessingml.document`]: office('word'),
  [`${OFFICE}spreadsheetml.sheet`]: office('xl'),
  [`${OFFICE}presentationml.presentation`]: office('ppt'),
  'application/zip': zip,
  // What people send over WhatsApp.
  'audio/ogg': (b) => b.subarray(0, 4).toString('latin1') === 'OggS',
  'audio/mpeg': (b) => b.subarray(0, 3).toString('latin1') === 'ID3' || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0),
  'audio/aac': (b) => b[0] === 0xff && (b[1]! & 0xf0) === 0xf0,
  'audio/amr': (b) => b.subarray(0, 5).toString('latin1') === '#!AMR',
  'audio/mp4': mp4,
  'video/mp4': mp4,
  'video/3gpp': mp4,
  'text/plain': text,
  'text/csv': text,
};

/** Lets the browser put one file, of exactly this size and type, in the incoming part. */
export const uploadLink = (s: StorageSetup, workspaceId: string, fileId: string, contentType: string, size: number, at?: Date): string =>
  presignAws(s.key, s.region, 's3', 'PUT', incomingUrl(s, workspaceId, fileId), 900, { 'content-length': String(size), 'content-type': contentType }, at);

/** Opens a checked file for one minute. Always a download: nothing from a client runs on the bucket's address. */
export function downloadLink(s: StorageSetup, workspaceId: string, fileId: string, attempt: number, name: string, contentType: string, at?: Date): string {
  const url = copyUrl(s, workspaceId, fileId, attempt);
  const plain = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  url.searchParams.set('response-content-disposition', `attachment; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`);
  url.searchParams.set('response-content-type', contentType);
  return presignAws(s.key, s.region, 's3', 'GET', url, 60, {}, at);
}

export type StorageFetch = typeof fetch;
/** Looks for viruses: the name of what it found, or null. Throws when it cannot look. */
export type VirusScan = (body: Buffer) => Promise<string | null>;

/** Asks ClamAV over its own protocol (INSTREAM). */
export const clamScan = ({ host, port }: ScannerSetup): VirusScan => (body) => new Promise((resolve, reject) => {
  const socket = connect({ host, port });
  let answer = '';
  socket.setTimeout(60_000, () => socket.destroy(new Error('scanner timed out')));
  socket.on('error', reject);
  socket.on('data', (d) => { if (answer.length < 1000) answer += d.toString('utf8'); });
  socket.on('close', () => {
    const said = answer.replace(/\0/g, '').trim();
    if (/^stream: OK$/.test(said)) resolve(null);
    else if (said.endsWith(' FOUND')) resolve(said.slice('stream: '.length, -' FOUND'.length));
    else reject(new Error('scanner gave no answer'));
  });
  socket.write('zINSTREAM\0');
  for (let at = 0; at < body.length; at += 65_536) {
    const chunk = body.subarray(at, at + 65_536);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(chunk.length);
    socket.write(size);
    socket.write(chunk);
  }
  socket.write(Buffer.alloc(4));
});

async function call(s: StorageSetup, go: StorageFetch, method: 'GET' | 'PUT' | 'DELETE', url: URL, body?: Buffer, contentType?: string, at?: Date, gone?: AbortSignal): Promise<Response> {
  const headers = signAws(s.key, s.region, 's3', method, url, contentType ? { 'content-type': contentType } : {}, body ?? '', at);
  return go(url, { method, headers, ...(body && { body: new Uint8Array(body) }), signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(gone ? [gone] : [])]), redirect: 'error' });
}

/** Puts bytes we took in ourselves where the browser puts an upload, to be checked like one. */
export async function putIncoming(s: StorageSetup, workspaceId: string, fileId: string, body: Buffer, contentType: string, go: StorageFetch = fetch, gone?: AbortSignal): Promise<void> {
  const res = await call(s, go, 'PUT', incomingUrl(s, workspaceId, fileId), body, contentType, undefined, gone);
  await res.body?.cancel();
  if (!res.ok) throw new Error(`storage answered ${res.status}`);
}
/** The bytes of a checked file. */
export async function readStored(s: StorageSetup, workspaceId: string, fileId: string, attempt: number, go: StorageFetch = fetch): Promise<Buffer> {
  const res = await call(s, go, 'GET', copyUrl(s, workspaceId, fileId, attempt));
  if (!res.ok) throw new Error(`storage answered ${res.status}`);
  return readBytes(res, 100_000_000);
}

type Checked = 'ready' | 'virus' | 'type' | 'size' | 'missing' | 'retry';
interface Due { id: string; workspace_id: string; content_type: string; size_bytes: string | number; attempt: number }

/** Reads an upload once, checks those bytes, and stores the same bytes where they can be opened. */
async function check(s: StorageSetup, f: Due, began: number, scan: VirusScan | null, go: StorageFetch): Promise<Checked> {
  const res = await call(s, go, 'GET', incomingUrl(s, f.workspace_id, f.id));
  if (res.status === 404) return 'missing';
  if (!res.ok) return 'retry';
  // Nothing signs this header, and a packed file could unpack to far more than its size.
  if (res.headers.get('content-encoding')) { await res.body?.cancel(); return 'type'; }
  const size = Number(f.size_bytes);
  // Storage enforces the signed size; this keeps a store that does not from filling memory.
  if (Number(res.headers.get('content-length') ?? size) !== size) { await res.body?.cancel(); return 'size'; }
  const body = await readBytes(res, size).catch((err: unknown) => { if (err instanceof RangeError) return null; throw err; });
  if (body?.length !== size) return 'size';
  if (!FILE_KINDS[f.content_type]?.(body)) return 'type';
  if (scan && (await scan(body))) return 'virus';
  // Not after its turn: storage refuses a signature older than 15 minutes, so no copy turns up after a removal has looked for the last time.
  const at = new Date();
  if (at.getTime() - began > 5 * 60_000) return 'retry';
  const put = await call(s, go, 'PUT', copyUrl(s, f.workspace_id, f.id, f.attempt), body, f.content_type, at);
  return put.ok ? 'ready' : 'retry';
}

/** Checks one upload: big files do not add up in memory, and a slow one is done well before another worker may take it. Answers how many. */
export async function checkFiles(db: Db, s: StorageSetup, scan: VirusScan | null, go: StorageFetch = fetch): Promise<number> {
  const began = Date.now();
  const { rows: due } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from file_claim(1)`))) as unknown as { rows: Due[] };
  for (const f of due) {
    const result = await check(s, f, began, scan, go).catch((): Checked => 'retry');
    const { rows: [r] } = (await asJobRunner(db, (tx) => tx.execute(sql`select file_checked(${f.id}::uuid, ${f.workspace_id}::uuid, ${f.attempt}, ${result}) as counted`))) as unknown as { rows: { counted: boolean }[] };
    const drop = (url: URL) => call(s, go, 'DELETE', url).then((x) => x.body?.cancel(), () => {});
    // A blocked or copied upload is not needed any more, unless another try has taken over and still reads it; if this fails, the bucket's own rule clears incoming/ after a day.
    if (r!.counted && result !== 'retry') await drop(incomingUrl(s, f.workspace_id, f.id));
    // Copies nobody will open: its own when it does not count, and those of tries that stopped before. If this fails, they go with the file.
    if (result === 'retry' || (result === 'ready' && !r!.counted)) await drop(copyUrl(s, f.workspace_id, f.id, f.attempt));
    else if (result === 'ready') for (let n = 1; n < f.attempt; n++) await drop(copyUrl(s, f.workspace_id, f.id, n));
  }
  return due.length;
}

/** Takes deleted files out of the bucket. Answers how many it tried. */
export async function removeFiles(db: Db, s: StorageSetup, go: StorageFetch = fetch): Promise<number> {
  const { rows: due } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from file_removal_claim(20)`))) as unknown as { rows: { file_id: string; workspace_id: string; copies: number; attempt: number }[] };
  await Promise.all(due.map(async (f) => {
    try {
      const urls = [incomingUrl(s, f.workspace_id, f.file_id), ...Array.from({ length: f.copies }, (_, i) => copyUrl(s, f.workspace_id, f.file_id, i + 1))];
      const answers = await Promise.all(urls.map((url) => call(s, go, 'DELETE', url)));
      if (answers.every((r) => r.ok || r.status === 404)) await asJobRunner(db, (tx) => tx.execute(sql`select file_removed(${f.file_id}::uuid, ${f.attempt})`));
    } catch { /* it stays queued and is tried again later */ }
  }));
  return due.length;
}
