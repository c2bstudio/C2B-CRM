import { setTimeout } from 'node:timers/promises';

/** An account someone connected (Google, WhatsApp) can go at any moment: nothing more is asked of the service with it then. */

/** The account went while this was in hand. */
export class Disconnected extends Error {}
/** Whether a try may go on. `out`: its request is under way already, so only the account being gone cuts it off. It also notes that a request is out (account_call), for fifteen seconds, so disconnecting can wait for it. */
export type Still = (out?: boolean) => Promise<boolean>;
/** How often a request that goes on is asked about again. */
const LOOK_EVERY = 2_000;

export const stillConnected = async (still: Still): Promise<void> => {
  if (!(await still())) throw new Disconnected('No longer connected');
};

/** One request, cut off soon after the account is gone, or once nobody can say whether it is. */
export async function whileConnected<T>(still: Still, work: (gone: AbortSignal) => Promise<T>): Promise<T> {
  await stillConnected(still);
  const gone = new AbortController();
  let seen = Date.now();
  let look: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (Date.now() - seen > 4 * LOOK_EVERY) gone.abort();
    if (look || gone.signal.aborted) return;
    const at = Date.now();
    look = still(true).then((ok) => { if (ok) seen = at; else gone.abort(); }, () => {}).finally(() => { look = null; });
  }, LOOK_EVERY);
  try {
    return await work(gone.signal);
  } finally {
    clearInterval(timer);
    // Or it would note the call as out after it ended. Not for ever: the answer we have still has to be written down.
    await Promise.race([look, setTimeout(4 * LOOK_EVERY, undefined, { ref: false })]);
  }
}
