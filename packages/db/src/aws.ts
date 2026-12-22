import { createHash, createHmac } from 'node:crypto';

/** The two halves of an AWS key; the secret never leaves the server. */
export interface AwsKey { id: string; secret: string }

const hmac = (key: string | Buffer, text: string) => createHmac('sha256', key).update(text).digest();
const sha = (body: string | Buffer) => createHash('sha256').update(body).digest('hex');

/** Percent-encodes as AWS does, which is stricter than encodeURIComponent. */
export const awsEncode = (v: string): string => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function signature(key: AwsKey, region: string, service: string, time: string, request: string): { scope: string; signature: string } {
  const scope = `${time.slice(0, 8)}/${region}/${service}/aws4_request`;
  const day = hmac(hmac(hmac(hmac(`AWS4${key.secret}`, time.slice(0, 8)), region), service), 'aws4_request');
  return { scope, signature: hmac(day, ['AWS4-HMAC-SHA256', time, scope, sha(request)].join('\n')).toString('hex') };
}
const stamp = (at: Date) => at.toISOString().replace(/[-:]|\.\d{3}/g, '');
const query = (url: URL) => [...url.searchParams].map(([k, v]) => `${awsEncode(k)}=${awsEncode(v)}`).sort().join('&');

/**
 * The headers that sign a request (AWS Signature Version 4). `path` in the URL
 * must already be encoded; services other than S3 have it encoded once more.
 */
export function signAws(key: AwsKey, region: string, service: string, method: string, url: URL, headers: Record<string, string>, body: string | Buffer, at = new Date()): Record<string, string> {
  const time = stamp(at);
  const all: Record<string, string> = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim()])), host: url.host, 'x-amz-date': time,
    ...(service === 's3' && { 'x-amz-content-sha256': sha(body) }) };
  const names = Object.keys(all).sort();
  const path = service === 's3' ? url.pathname : url.pathname.split('/').map(awsEncode).join('/');
  const request = [method, path, query(url), ...names.map((n) => `${n}:${all[n]}`), '', names.join(';'), sha(body)].join('\n');
  const s = signature(key, region, service, time, request);
  const { host: _host, ...sent } = all;
  return { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${key.id}/${s.scope}, SignedHeaders=${names.join(';')}, Signature=${s.signature}` };
}

/** An address that carries its own signature, for a browser to use once within `seconds`. Only for S3. */
export function presignAws(key: AwsKey, region: string, service: string, method: string, url: URL, seconds: number, headers: Record<string, string> = {}, at = new Date()): string {
  const time = stamp(at);
  const all: Record<string, string> = { ...headers, host: url.host };
  const names = Object.keys(all).sort();
  const signed = new URL(url);
  signed.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
  signed.searchParams.set('X-Amz-Credential', `${key.id}/${time.slice(0, 8)}/${region}/${service}/aws4_request`);
  signed.searchParams.set('X-Amz-Date', time);
  signed.searchParams.set('X-Amz-Expires', String(seconds));
  signed.searchParams.set('X-Amz-SignedHeaders', names.join(';'));
  const request = [method, url.pathname, query(signed), ...names.map((n) => `${n}:${all[n]}`), '', names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
  // Written out in AWS's own encoding: URLSearchParams writes a space as +.
  return `${url.origin}${url.pathname}?${query(signed)}&X-Amz-Signature=${signature(key, region, service, time, request).signature}`;
}
