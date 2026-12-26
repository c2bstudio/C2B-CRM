import { createVerify, X509Certificate } from 'node:crypto';

export interface SnsMessage {
  Type: string; MessageId: string; TopicArn: string; Message: string; Timestamp: string; SignatureVersion: string; Signature: string; SigningCertURL: string;
  Subject?: string; SubscribeURL?: string; Token?: string;
}
const FIELDS: Record<string, (keyof SnsMessage)[]> = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
  SubscriptionConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
};
const CERT = /^SimpleNotificationService-[A-Za-z0-9]{1,80}\.pem$/;
const HOUR = 60 * 60 * 1000;

/** Reads and checks what Amazon SNS posts to us; null for anything not signed by Amazon, for one of our topics (their names, with commas between), within the hour. */
export async function openSns(body: unknown, topics: string, getCert: (url: string) => Promise<string>, now = Date.now()): Promise<SnsMessage | null> {
  let m: SnsMessage;
  try {
    m = (typeof body === 'string' ? JSON.parse(body) : body) as SnsMessage;
  } catch {
    return null;
  }
  const topic = topics.split(',').find((t) => t === m?.TopicArn);
  if (!topic) return null;
  // The exact host of our topic's region: a wildcard would also match someone's bucket, such as sns.s3-us-west-2.amazonaws.com.
  const amazon = `https://sns.${topic.split(':')[3]}.amazonaws.com/`;
  const fields = m && typeof m === 'object' && typeof m.Type === 'string' && Object.hasOwn(FIELDS, m.Type) ? FIELDS[m.Type]! : null;
  if (!fields || fields.some((f) => m[f] !== undefined && typeof m[f] !== 'string') || typeof m.Signature !== 'string') return null;
  // Version 1 signs with SHA-1; the topic is set to version 2.
  if (m.SignatureVersion !== '2' || typeof m.SigningCertURL !== 'string' || !m.SigningCertURL.startsWith(amazon) || !CERT.test(m.SigningCertURL.slice(amazon.length))) return null;
  if (!(Math.abs(now - Date.parse(m.Timestamp)) < HOUR)) return null;
  const signed = fields.filter((f) => m[f] !== undefined).map((f) => `${f}\n${m[f]}\n`).join('');
  // Not caught: Amazon tries again after our error, but not after a refusal.
  const cert = await getCert(m.SigningCertURL);
  try {
    const key = new X509Certificate(cert).publicKey;
    if (!createVerify('RSA-SHA256').update(signed).verify(key, m.Signature, 'base64')) return null;
  } catch {
    return null;
  }
  return m.Type === 'SubscriptionConfirmation' && !m.SubscribeURL?.startsWith(`${amazon}?Action=ConfirmSubscription&`) ? null : m;
}
