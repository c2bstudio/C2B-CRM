import assert from 'node:assert/strict';
import { test } from 'node:test';
import { look, page } from './worker.js';

const env = { WEB_URL: 'https://app.test', API_URL: 'https://api.test' };
const answers = (fn) => async (url) => fn(String(url));
const ok = () => new Response('ok');

test('says everything works when both answer', async () => {
  const parts = await look(env, answers(ok));
  assert.deepEqual(parts.map((p) => p.up), [true, true]);
  assert.match(page(parts, env), /<h1>Everything works<\/h1>/);
});

test('shows an incident when the app is down', async () => {
  const parts = await look(env, answers((url) => { if (url.startsWith(env.WEB_URL)) throw new TypeError('no connection'); return ok(); }));
  assert.deepEqual(parts.map((p) => p.up), [false, true]);
  assert.match(page(parts, env), /Part of the CRM is down/);
});

test('counts an error answer as down, but not one lost request', async () => {
  let calls = 0;
  const parts = await look(env, answers((url) => (url.startsWith(env.API_URL) ? new Response('', { status: 503 }) : calls++ ? ok() : new Response('', { status: 502 }))));
  assert.deepEqual(parts.map((p) => p.up), [true, false]);
});

test('writes the notice as text', () => {
  assert.doesNotMatch(page([], { ...env, NOTICE: '<script>x</script>' }), /<script>/);
});
