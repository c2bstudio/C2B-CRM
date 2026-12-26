import { expect, it } from 'vitest';
import type { Db } from '@c2b/db';
import { callsOver } from '../src/public-api/calls-out.js';

const who = { workspaceId: '00000000-0000-4000-8000-000000000001', userId: '00000000-0000-4000-8000-000000000002' };

/** A database that answers one look after another; null is a look that fails. */
const answering = (looks: (string[] | null)[]) => {
  let asked = 0;
  const db = { transaction: async (work: (tx: unknown) => unknown) => {
    const claims = looks[Math.min(asked++, looks.length - 1)];
    if (!claims) throw new Error('connection lost');
    return work({ execute: async () => ({ rows: claims!.map((claim) => ({ claim })) }) });
  } } as unknown as Db;
  return { db, asked: () => asked };
};

it.each([['a list of calls', ['one']], ['one webhook', { id: who.workspaceId }]] as const)('keeps waiting when a look fails: %s', async (_, of) => {
  const { db, asked } = answering([null, ['one'], null, []]);
  await callsOver(db, who, of as string[] | { id: string }, 1);
  expect(asked()).toBe(4);
});

it('ends by itself, without an error, when every look fails', async () => {
  const { db, asked } = answering([null]);
  await callsOver(db, who, ['one'], 1);
  expect(asked()).toBe(24);
});
