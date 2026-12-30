import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { PrintDocument } from '@c2b/schemas';
import { CONFIG } from '../tokens.js';
import type { Config } from '../config.js';

/** Each takes about 200 MB of memory while it runs. */
const AT_ONCE = 2;
const WAITING = 10;
const TIMEOUT = 25_000;
/** PDFs kept, so a second click or a second reader costs nothing. */
const KEPT = 30;

const busy = () => new ServiceUnavailableException({ error: { code: 'pdf_busy', message: 'The PDF could not be made right now. Try again in a minute, or print the page.' } });

export interface Pdf { name: string; body: Buffer }

/** Makes the PDF of a proposal or invoice: the web app's own page, printed by a headless Chromium. */
@Injectable()
export class PdfService {
  private running = 0;
  private readonly queue: (() => void)[] = [];
  private readonly kept = new Map<string, Promise<Buffer>>();

  constructor(@Inject(CONFIG) private readonly config: Config) {}

  get on(): boolean {
    return !!this.config.CHROMIUM_PATH;
  }

  async make(doc: PrintDocument): Promise<Pdf> {
    if (!this.on) throw new NotFoundException({ error: { code: 'pdf_off', message: 'PDFs are not set up on this server. Print the page instead.' } });
    // All that is on the page is in the key, so a change is never answered with an old PDF.
    const key = createHash('sha256').update(JSON.stringify(doc)).digest('base64');
    let work = this.kept.get(key);
    this.kept.delete(key);
    if (!work) {
      work = this.inTurn(() => this.print(doc));
      work.catch(() => { if (this.kept.get(key) === work) this.kept.delete(key); });
    }
    this.kept.set(key, work);
    if (this.kept.size > KEPT) this.kept.delete(this.kept.keys().next().value!);
    return { name: `${doc.number ?? 'draft'}.pdf`.replaceAll('/', '-'), body: await work };
  }

  private async inTurn<T>(work: () => Promise<T>): Promise<T> {
    if (this.running >= AT_ONCE) {
      if (this.queue.length >= WAITING) throw busy();
      await new Promise<void>((go) => this.queue.push(go)); // the place of the one that ended is ours
    } else this.running++;
    try {
      return await work();
    } finally {
      const next = this.queue.shift();
      if (next) next(); else this.running--;
    }
  }

  protected async print(doc: PrintDocument): Promise<Buffer> {
    const profile = await mkdtemp(join(tmpdir(), 'pdf-'));
    // Nothing of ours goes to it but the paths a program needs: no keys, no database address.
    const env = Object.fromEntries(['PATH', 'SystemRoot', 'TEMP', 'TMP', 'LOCALAPPDATA'].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
    const chrome = spawn(this.config.CHROMIUM_PATH!, [
      '--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--lang=en-IN', '--no-first-run', '--disable-extensions', '--disable-sync',
      '--disable-background-networking', '--disable-gpu', '--disable-dev-shm-usage',
      // It finds our own web app and no other address.
      `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${new URL(this.config.WEB_ORIGIN).hostname}`,
      // Containers forbid what its sandbox needs. It opens one page, our own, which shows people's text as text.
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], env: { ...env, HOME: profile }, windowsHide: true });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.drive(chrome, doc),
        new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('Printing took too long')), TIMEOUT); }),
      ]);
    } catch (err) {
      throw Object.assign(busy(), { cause: err });
    } finally {
      clearTimeout(timer);
      const ended = chrome.exitCode !== null || chrome.signalCode !== null || chrome.pid === undefined;
      const gone = ended ? undefined : new Promise((done) => chrome.once('exit', done));
      chrome.kill('SIGKILL');
      await gone;
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  }

  private async drive(chrome: ChildProcess, doc: PrintDocument): Promise<Buffer> {
    const ask = talk(chrome);
    const { targetId } = await ask('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await ask('Target.attachToTarget', { targetId, flatten: true });
    const { errorText } = await ask('Page.navigate', { url: `${this.config.WEB_ORIGIN}/render` }, sessionId);
    if (errorText) throw new Error(`The page to print did not open: ${errorText}`);
    const run = async (expression: string) => {
      const said = await ask('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (said.exceptionDetails) throw new Error('The page to print failed');
      return said.result?.value;
    };
    const open = () => run('typeof window.showDocument === "function"');
    while (!(await open())) await new Promise((r) => setTimeout(r, 50));
    // JSON is an expression JavaScript reads as the same values and nothing more.
    await run(`window.showDocument(${JSON.stringify(doc)})`);
    // The page takes it away when it breaks: what is there now is an error page, not the document.
    if (!(await open())) throw new Error('The page to print broke');
    const { data } = await ask('Page.printToPDF', { printBackground: true, preferCSSPageSize: true }, sessionId);
    return Buffer.from(data, 'base64');
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Answer = Record<string, any>;

/** Questions to the browser and their answers, over its pipe: JSON, each ending in a zero byte. */
function talk(chrome: ChildProcess) {
  const [to, from] = [chrome.stdio[3] as Writable, chrome.stdio[4] as Readable];
  const open = new Map<number, { yes: (a: Answer) => void; no: (e: Error) => void }>();
  let gone: Error | null = null;
  const end = (err: Error) => { gone ??= err; for (const o of open.values()) o.no(gone); open.clear(); };
  chrome.on('error', end);
  chrome.on('exit', () => end(new Error('The browser stopped')));
  to.on('error', end);
  from.on('error', end);
  let parts: Buffer[] = [];
  from.on('data', (chunk: Buffer) => {
    for (let at; (at = chunk.indexOf(0)) >= 0; chunk = chunk.subarray(at + 1)) {
      const said = JSON.parse(Buffer.concat([...parts, chunk.subarray(0, at)]).toString()) as { id?: number; result?: Answer; error?: { message: string } };
      parts = [];
      const asked = said.id === undefined ? undefined : open.get(said.id);
      if (!asked) continue;
      open.delete(said.id!);
      if (said.error) asked.no(new Error(said.error.message)); else asked.yes(said.result ?? {});
    }
    parts.push(chunk);
  });
  let last = 0;
  return (method: string, params: object, sessionId?: string) => new Promise<Answer>((yes, no) => {
    if (gone) return no(gone);
    open.set(++last, { yes, no });
    to.write(`${JSON.stringify({ id: last, method, params, sessionId })}\0`);
  });
}

interface Reply { header(name: string, value: string): Reply }
/** The headers of a PDF to save; returned as the body. */
export function sendPdf(res: Reply, { name, body }: Pdf): Buffer {
  res.header('content-type', 'application/pdf').header('content-disposition', `attachment; filename="${name}"`).header('cache-control', 'private, no-store');
  return body;
}
