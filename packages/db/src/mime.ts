/** Reads raw emails, and writes them. Every scan goes forward once, so a hostile email cannot make it slow. */

export interface Address { name: string | null; email: string }
export interface MailFile { name: string; type: string; body: Buffer }
export interface ReadMail {
  from: Address | null; replyTo: Address | null; to: Address[]; subject: string; messageId: string | null; refs: string[]; date: Date | null; headers: Map<string, string>;
  text: string; files: MailFile[];
}

const MAX_PARTS = 100;
const EMAIL = /^[^@\s<>"(),:;[\]\\]{1,64}@[^@\s<>"(),:;[\]\\]{1,190}\.[^@\s<>"(),:;[\]\\]{2,63}$/;

function decodeBytes(body: Buffer, charset: string): string {
  try { return new TextDecoder(charset || 'utf-8').decode(body); } catch { return new TextDecoder('utf-8').decode(body); }
}
const unquote = (text: string, underscores = false): Buffer =>
  Buffer.from((underscores ? text.replaceAll('_', ' ') : text.replace(/=\r?\n/g, '')).replace(/=([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1');

/** RFC 2047: =?utf-8?B?…?= in a header. */
export function decodeWords(value: string): string {
  return value.replace(/(=\?[^?\s]{1,40}\?[bqBQ]\?[^?\s]{0,1000}\?=)\s+(?==\?)/g, '$1')
    .replace(/=\?([^?\s*]{1,40})(?:\*[^?\s]{0,20})?\?([bqBQ])\?([^?\s]{0,1000})\?=/g, (_, charset: string, kind: string, text: string) =>
      decodeBytes(kind.toLowerCase() === 'b' ? Buffer.from(text, 'base64') : unquote(text, true), charset));
}
/** One line without control characters. */
export const oneLine = (text: string, max: number): string => Array.from(text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\p{Cs}/gu, '').replace(/ {2,}/g, ' ').trim()).slice(0, max).join('');

export function readAddresses(value: string | undefined): Address[] {
  const parts: string[] = [];
  let part = '';
  let quoted = false;
  for (const c of (value ?? '').slice(0, 20_000)) {
    if (c === '"') quoted = !quoted;
    if (c === ',' && !quoted) { parts.push(part); part = ''; } else part += c;
  }
  return [...parts, part].slice(0, 100).flatMap((p) => {
    const open = p.lastIndexOf('<');
    const email = (open >= 0 ? p.slice(open + 1).split('>')[0]! : p).trim();
    if (!EMAIL.test(email)) return [];
    const name = open >= 0 ? oneLine(decodeWords(p.slice(0, open)).replace(/["\\]/g, ''), 200) : '';
    return [{ name: name || null, email }];
  });
}
export const readIds = (value: string | undefined): string[] => ((value ?? '').slice(0, 20_000).match(/<[^<>\s]{1,498}>/g) ?? []).slice(-30);

function readHeaders(raw: Buffer): { headers: Map<string, string>; body: Buffer } {
  let end = raw.indexOf('\r\n\r\n');
  let skip = 4;
  const bare = raw.indexOf('\n\n');
  if (bare >= 0 && (end < 0 || bare < end)) { end = bare; skip = 2; }
  // A part may begin with its empty line: no headers at all.
  const none = raw.subarray(0, 2).toString('latin1') === '\r\n' ? 2 : raw[0] === 10 ? 1 : 0;
  if (none) return { headers: new Map(), body: raw.subarray(none) };
  const headers = new Map<string, string>();
  // Header bytes are ASCII, or UTF-8 when the sender does as they like.
  const text = (end < 0 ? raw : raw.subarray(0, end)).subarray(0, 500_000).toString('utf8').replace(/\r?\n[ \t]+/g, ' ');
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf(':');
    const name = line.slice(0, at).trim().toLowerCase();
    if (at > 0 && !headers.has(name)) headers.set(name, line.slice(at + 1).trim());
  }
  return { headers, body: end < 0 ? Buffer.alloc(0) : raw.subarray(end + skip) };
}

/** `text/plain; charset="utf-8"; name*=UTF-8''a%20b` */
function readParams(value: string): { type: string; params: Map<string, string> } {
  const pieces: string[] = [];
  let piece = '';
  let quoted = false;
  for (const c of value.slice(0, 5000)) {
    if (c === '"') { quoted = !quoted; continue; }
    if (c === ';' && !quoted) { pieces.push(piece); piece = ''; } else piece += c;
  }
  pieces.push(piece);
  const params = new Map<string, string>();
  for (const p of pieces.slice(1)) {
    const at = p.indexOf('=');
    if (at > 0) params.set(p.slice(0, at).trim().toLowerCase(), p.slice(at + 1).trim());
  }
  return { type: pieces[0]!.trim().toLowerCase(), params };
}
function readParam(params: Map<string, string>, name: string): string | null {
  const plain = params.get(name);
  // RFC 2231: long names come in numbered pieces, encoded ones with a star.
  const pieces = [...Array(20).keys()].map((i) => params.get(`${name}*${i}*`) ?? params.get(`${name}*${i}`));
  const long = params.get(`${name}*`) ?? (pieces[0] !== undefined ? pieces.filter((p) => p !== undefined).join('') : undefined);
  if (long !== undefined) {
    const [charset, , ...rest] = long.split("'");
    if (!rest.length) return long;
    return decodeBytes(Buffer.from(rest.join("'").replace(/%([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1'), charset ?? '');
  }
  return plain === undefined ? null : decodeWords(plain);
}

function splitParts(body: Buffer, boundary: string): Buffer[] {
  const mark = Buffer.from(`--${boundary}`, 'latin1');
  const parts: Buffer[] = [];
  let from = -1;
  for (let at = body.indexOf(mark); at >= 0 && parts.length < MAX_PARTS; at = body.indexOf(mark, at + mark.length)) {
    if (at > 0 && body[at - 1] !== 10) continue;
    // The whole line, or it is text that happens to begin like one.
    const end = body.indexOf(10, at);
    if (!/^(--)?[ \t]*\r?$/.test(body.subarray(at + mark.length, end < 0 ? undefined : end).toString('latin1'))) continue;
    if (from >= 0) parts.push(body.subarray(from, Math.max(from, at - (body[at - 2] === 13 ? 2 : 1))));
    const after = at + mark.length;
    if (body[after] === 45 && body[after + 1] === 45) return parts;
    const line = body.indexOf(10, after);
    if (line < 0) return parts;
    from = line + 1;
  }
  if (from >= 0 && parts.length < MAX_PARTS) parts.push(body.subarray(from));
  return parts;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '\u2014', ndash: '\u2013', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·', euro: '€', pound: '£', zwnj: '', zwj: '', shy: '' };
const point = (n: number) => (n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '');
const decodeEntities = (t: string) => t.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/g, (all, d?: string, h?: string, n?: string) =>
  (d ? point(Number(d)) : h ? point(parseInt(h, 16)) : ENTITIES[n!.toLowerCase()] ?? all));
const BREAKS = new Set(['br', 'p', 'div', 'tr', 'table', 'ul', 'ol', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'pre', 'section', 'article', 'header', 'footer']);
const SILENT = new Set(['script', 'style', 'head', 'title', 'noscript', 'template', 'svg', 'iframe', 'object']);

/** The words of an HTML email. Only words come out, so what is shown can never be markup. */
export function htmlToText(html: string): string {
  let out = '';
  let link: { url: string; from: number } | null = null;
  // Only these letters: others can change the length, and every place after them.
  const lower = html.replace(/[A-Z]+/g, (t) => t.toLowerCase());
  for (let at = 0; at < html.length;) {
    const open = html.indexOf('<', at);
    if (open < 0) { out += decodeEntities(html.slice(at).replace(/\s+/g, ' ')); break; }
    if (open > at) out += decodeEntities(html.slice(at, open).replace(/\s+/g, ' '));
    if (html.startsWith('<!--', open)) { const end = html.indexOf('-->', open + 4); at = end < 0 ? html.length : end + 3; continue; }
    const name = /^<(\/?)([a-zA-Z][a-zA-Z0-9]{0,15})/.exec(html.slice(open, open + 20));
    if (!name && !/^<[/!?]/.test(html.slice(open, open + 2))) { out += '<'; at = open + 1; continue; }
    const close = html.indexOf('>', open);
    if (close < 0) break;
    const tag = name?.[2]!.toLowerCase() ?? '';
    at = close + 1;
    if (!name) continue;
    if (!name[1] && SILENT.has(tag)) {
      const end = lower.indexOf(`</${tag}`, at);
      const past = end < 0 ? -1 : html.indexOf('>', end);
      at = past < 0 ? html.length : past + 1;
    } else if (tag === 'li' && !name[1]) out += '\n- ';
    else if (BREAKS.has(tag)) out += tag === 'p' && !name[1] ? '\n\n' : '\n';
    else if ((tag === 'td' || tag === 'th') && name[1]) out += ' ';
    else if (tag === 'a' && !name[1]) {
      const href = /\shref\s{0,5}=\s{0,5}["']?(https?:\/\/[^"'\s>]{1,1000})/i.exec(html.slice(open, Math.min(close, open + 4000)));
      link = href ? { url: decodeEntities(href[1]!), from: out.length } : null;
    } else if (tag === 'a' && link) {
      // Long tracking addresses would drown the words.
      if (link.url.length <= 200 && out.length > link.from && !out.slice(link.from).includes(link.url.replace(/^https?:\/\//, '').replace(/\/$/, ''))) out += ` (${link.url})`;
      link = null;
    }
  }
  return out;
}
/** Text as it is kept: no control characters, no long runs of nothing, never empty. */
export function tidyText(text: string, max = 49_000): string {
  const t = text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b\ufeff]/g, '').replace(/\p{Cs}/gu, '')
    .split('\n').map((l) => l.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return t.length > max ? `${t.slice(0, max).replace(/\p{Cs}$/u, '')}\n\n[The rest of this email is left out.]` : t || '(no text)';
}

export function readMail(raw: Buffer): ReadMail {
  const top = readHeaders(raw);
  const plain: string[] = [];
  const html: string[] = [];
  const files: MailFile[] = [];
  let seen = 0;
  const walk = (part: { headers: Map<string, string>; body: Buffer }, depth: number): void => {
    if (++seen > MAX_PARTS) return;
    const { type, params } = readParams(part.headers.get('content-type') ?? 'text/plain');
    if (type.startsWith('multipart/') && depth < 10) {
      const boundary = params.get('boundary');
      if (boundary && boundary.length <= 200) for (const p of splitParts(part.body, boundary)) walk(readHeaders(p), depth + 1);
      return;
    }
    const coding = (part.headers.get('content-transfer-encoding') ?? '').toLowerCase().trim();
    const body = coding === 'base64' ? Buffer.from(part.body.toString('latin1'), 'base64') : coding === 'quoted-printable' ? unquote(part.body.toString('latin1')) : part.body;
    const place = readParams(part.headers.get('content-disposition') ?? '');
    const name = readParam(place.params, 'filename') ?? readParam(params, 'name');
    if (place.type === 'attachment' || name || !type.startsWith('text/')) {
      files.push({ name: name ?? (type === 'message/rfc822' ? 'email.eml' : 'file'), type, body });
    } else (type === 'text/html' ? html : plain).push(decodeBytes(body, params.get('charset') ?? 'utf-8'));
  };
  walk(top, 0);
  const h = (name: string) => top.headers.get(name);
  const date = new Date(h('date') ?? '');
  const words = plain.join('\n').trim() ? plain.join('\n') : htmlToText(html.join('\n'));
  return {
    headers: top.headers, from: readAddresses(h('from'))[0] ?? null, replyTo: readAddresses(h('reply-to'))[0] ?? null, to: readAddresses(h('to')), subject: oneLine(decodeWords(h('subject') ?? ''), 300),
    messageId: readIds(h('message-id'))[0] ?? null, refs: [...new Set([...readIds(h('references')), ...readIds(h('in-reply-to'))])], date: Number.isNaN(date.getTime()) ? null : date, text: tidyText(words), files,
  };
}

/** A header value in pieces of at most 75 characters, safe for any name or language. */
const word = (text: string): string => {
  const pieces = [''];
  for (const c of oneLine(text, 300)) {
    if (Buffer.byteLength(pieces.at(-1)! + c) > 45) pieces.push('');
    pieces[pieces.length - 1] += c;
  }
  return pieces.map((p) => `=?UTF-8?B?${Buffer.from(p).toString('base64')}?=`).join('\r\n ');
};
const lines = (body: Buffer) => body.toString('base64').replace(/.{76}/g, '$&\r\n');

export interface WriteMail { from: Address; to: Address; replyTo?: string; subject: string; messageId: string; refs: string[]; text: string; files: MailFile[]; headers?: Record<string, string> }
export function writeMail(m: WriteMail): Buffer {
  for (const a of [m.from.email, m.to.email, m.replyTo]) if (a !== undefined && !EMAIL.test(a)) throw new Error('Not an email address');
  const address = (a: Address) => (a.name ? `${word(a.name)} <${a.email}>` : `<${a.email}>`);
  const edge = `=_${m.messageId.replace(/[^A-Za-z0-9]/g, '').slice(0, 50)}`;
  const text = ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', lines(Buffer.from(m.text.replace(/\r?\n/g, '\r\n')))];
  const refs = m.refs.filter((r) => /^<[^<>\s]{1,498}>$/.test(r));
  const head = [
    `From: ${address(m.from)}`, `To: ${address(m.to)}`, ...(m.replyTo ? [`Reply-To: <${m.replyTo}>`] : []), `Subject: ${word(m.subject)}`, `Message-ID: ${m.messageId}`, `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    ...(refs.length ? [`In-Reply-To: ${refs.at(-1)}`, `References: ${refs.join('\r\n ')}`] : []), ...Object.entries(m.headers ?? {}).map(([k, v]) => `${k}: ${v}`), 'MIME-Version: 1.0',
  ];
  if (!m.files.length) return Buffer.from([...head, ...text, ''].join('\r\n'));
  return Buffer.from([...head, `Content-Type: multipart/mixed; boundary="${edge}"`, '', `--${edge}`, ...text,
    ...m.files.flatMap((f) => [`--${edge}`, `Content-Type: ${f.type}`, 'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename*=UTF-8''${encodeURIComponent(f.name).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`, '', lines(f.body)]),
    `--${edge}--`, ''].join('\r\n'));
}
