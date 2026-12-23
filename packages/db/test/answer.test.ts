import { expect, it } from 'vitest';
import { readText } from '../src/answer.js';

it('reads an answer whole, and stops one that does not end', async () => {
  const bytes = new TextEncoder().encode('₹499');
  const slow = new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(new Uint8Array([b])); c.close(); } });
  expect(await readText(new Response(slow), bytes.length)).toBe('₹499');
  expect(await readText(new Response(null, { status: 204 }))).toBe('');
  let sent = 0;
  let stopped = false;
  const endless = new ReadableStream({ pull(c) { sent += 1000; c.enqueue(new Uint8Array(1000)); }, cancel() { stopped = true; } });
  await expect(readText(new Response(endless), 10_000)).rejects.toThrow('too large');
  expect(stopped).toBe(true);
  expect(sent).toBeLessThan(20_000);
});
