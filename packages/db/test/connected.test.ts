import { afterEach, expect, it, vi } from 'vitest';
import { Disconnected, whileConnected } from '../src/connected.js';

afterEach(() => { vi.useRealTimers(); });

it('cuts a request off when the account goes, and does not start one after that', async () => {
  vi.useFakeTimers();
  let there = true;
  const cut = whileConnected(async () => there, (gone) => new Promise<string>((r) => { gone.addEventListener('abort', () => r('cut off')); }));
  await vi.advanceTimersByTimeAsync(3_000);
  there = false;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await cut).toBe('cut off');
  await expect(whileConnected(async () => false, async () => 'asked')).rejects.toThrow(Disconnected);
});

it('hands on the answer when the question whether the account is there hangs', async () => {
  const start = Date.now();
  let asked = 0;
  const answer = whileConnected(() => (asked++ ? new Promise<boolean>(() => {}) : Promise.resolve(true)), () => new Promise<string>((r) => { setTimeout(() => r('sent'), 2_500); }));
  expect(await answer).toBe('sent');
  expect(asked).toBe(2);
  expect(Date.now() - start).toBeLessThan(15_000);
}, 20_000);
