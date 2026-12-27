import { expect, it } from 'vitest';
import { decodeWords, htmlToText, readAddresses, readMail, tidyText, writeMail } from '../src/mime.js';

const mail = (...lines: string[]) => Buffer.from(lines.join('\r\n'), 'latin1');

it('reads nested parts, old alphabets and long file names', () => {
  const m = readMail(mail(
    'From: "Rao, Asha" <asha@client.test>', 'To: x@y.test, Vera <v@z.test>', 'Subject: =?UTF-8?B?4KSo4KSu4KS4?= =?utf-8?Q?_caf=C3=A9?=', 'Message-ID: <1@client.test>', 'In-Reply-To: <0@us.test>', 'References: <a@us.test>',
    ' <0@us.test>', 'Date: Wed, 23 Dec 2026 10:00:00 +0530', 'Content-Type: multipart/mixed; boundary="out"', '', 'ignored', '--out', 'Content-Type: multipart/alternative; boundary=in', '', '--in',
    'Content-Type: text/plain; charset=iso-8859-1', 'Content-Transfer-Encoding: quoted-printable', '', 'Caf=E9 costs =', '5', '--in', 'Content-Type: text/html', '', '<b>no</b>', '--in--', '--out',
    "Content-Type: application/pdf; name=x", "Content-Disposition: attachment; filename*0*=UTF-8''long%20; filename*1=name.pdf", 'Content-Transfer-Encoding: base64', '', 'JVBE', 'Ri0=', '--out--', 'after'));
  expect(m).toMatchObject({ from: { name: 'Rao, Asha', email: 'asha@client.test' }, subject: 'नमस café', messageId: '<1@client.test>', refs: ['<a@us.test>', '<0@us.test>'], text: 'Café costs 5', date: new Date('2026-12-23T04:30:00Z') });
  expect(m.to.map((t) => t.email)).toEqual(['x@y.test', 'v@z.test']);
  expect(m.files.map((f) => [f.name, f.type, f.body.toString()])).toEqual([['long name.pdf', 'application/pdf', '%PDF-']]);
});

it('ends a part only at a whole boundary line', () => {
  const m = readMail(mail('Content-Type: multipart/mixed; boundary=b', '', '--b', 'Content-Type: text/plain', '', 'One', '--b-extra', '--bb', 'Two', '--b \t', 'Content-Type: text/plain; name=x.txt', 'Content-Disposition: attachment; filename=x.txt', '', 'file', '--b--', 'after'));
  expect(m.text).toBe('One\n--b-extra\n--bb\nTwo');
  expect(m.files.map((f) => [f.name, f.body.toString()])).toEqual([['x.txt', 'file']]);
});

it('keeps only the words of HTML', () => {
  const html = `<html><head><title>T</title><style>p{}</style></head><body onload="x()"><!-- <p>hid</p> --><p>Hi &amp; <b>bye</b>&nbsp;&#8377;5</p><script>alert(1)</script>
    <ul><li>one<li>two</ul><a href="https://a.test/x">Here</a> <a href="https://b.test">b.test</a> <a href="javascript:x()">bad</a> 1 < 2 <img src=x onerror=alert(1)></body>`;
  expect(tidyText(htmlToText(html))).toBe('Hi & bye ₹5\n\n- one\n- two\nHere (https://a.test/x) b.test bad 1 < 2');
  expect(readMail(mail('Content-Type: text/html', '', '&lt;script&gt;alert(1)&lt;/script&gt;')).text).toBe('<script>alert(1)</script>');
  expect(readMail(mail('Subject: x', '', '')).text).toBe('(no text)');
});

it('writes what it can read again', () => {
  const raw = writeMail({ from: { name: 'Zoë\r\nBcc: spy@x.test', email: 'a@us.test' }, to: { name: null, email: 'b@client.test' }, replyTo: 'box@in.test', subject: 'नमस्ते '.repeat(20), messageId: '<id@us.test>', refs: ['<1@x.test>', 'bad\r\nX: y'],
    text: 'Line one\nLine two ₹', files: [{ name: 'bill (1).pdf', type: 'application/pdf', body: Buffer.alloc(300, 7) }], headers: { 'X-Mark': '1' } });
  expect(raw.toString().split('\r\n\r\n')[0]).not.toMatch(/^Bcc|^X:/m);
  const m = readMail(raw);
  expect(m).toMatchObject({ from: { name: 'Zoë Bcc: spy@x.test', email: 'a@us.test' }, replyTo: { email: 'box@in.test' }, subject: 'नमस्ते '.repeat(20).trim(), messageId: '<id@us.test>', refs: ['<1@x.test>'], text: 'Line one\nLine two ₹' });
  expect(m.files[0]!.name).toBe('bill (1).pdf');
  expect(m.files[0]!.body.equals(Buffer.alloc(300, 7))).toBe(true);
  expect(() => writeMail({ from: { name: null, email: 'a@us.test' }, to: { name: null, email: 'x@y.test\r\nBcc: z@z.test' }, subject: '', messageId: '<x@y>', refs: [], text: '', files: [] })).toThrow();
});

it('stays quick and quiet with hostile input', () => {
  const start = Date.now();
  readMail(mail('Content-Type: multipart/mixed; boundary=a', '', '--a\n'.repeat(200_000)));
  htmlToText('<'.repeat(300_000));
  htmlToText('<a href="'.repeat(50_000));
  htmlToText('<script>'.repeat(50_000));
  decodeWords('=?utf-8?q?'.repeat(50_000));
  readAddresses('"<,'.repeat(50_000));
  tidyText('\n '.repeat(200_000));
  let deep = 'x';
  for (let i = 0; i < 50; i++) deep = `Content-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n${deep}\r\n--b${i}--`;
  readMail(Buffer.from(deep));
  expect(Date.now() - start).toBeLessThan(3000);
  expect(readAddresses('not an address, <x@y.test')).toEqual([{ name: null, email: 'x@y.test' }]);
});
