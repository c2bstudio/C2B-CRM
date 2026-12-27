import { sql, withTenant, type Db, type Tx } from '@c2b/db';

const claims = (r: unknown): string[] => (r as { rows: { claim: string }[] }).rows.map((c) => c.claim);

/**
 * The calls of webhooks that are off, and to Google for accounts that are gone or turned off, which are out right now.
 * Asked before a change that turned some off is saved: a
 * moment later someone may turn one on again, and its last call to the old place would not be waited for.
 * Every way a role, a place in the workspace or a key can end asks this, and then waits with callsOver().
 */
export const callsOut = async (tx: Tx): Promise<string[]> => claims(await tx.execute(sql`select c.claim from webhook_calls_out(null, null) c(claim)`));

/**
 * Waits for the calls that went out before a change was saved, so nothing goes to the old address, or signed with
 * only the old secret, once the person is told it is done. Takes one webhook, or what callsOut() found. Every call ends within ten seconds of asking where it goes, so after twelve none is left,
 * even one whose worker died before it could say so. Only a large email from someone's Gmail can take longer, and is not waited for to the end. Asked through a function of its own: whoever just left, or
 * gave up their own role, may not read the log any more.
 */
export async function callsOver(db: Db, who: { workspaceId: string; userId: string }, of: { id: string } | string[], every = 500): Promise<void> {
  let out = Array.isArray(of) ? of : null;
  const id = Array.isArray(of) ? null : of.id;
  for (let i = 0; i < 24 && (!out || out.length); i++) {
    out = await withTenant(db, { workspaceId: who.workspaceId, actorId: who.userId }, async (tx) => claims(await tx.execute(
      sql`select c.claim from webhook_calls_out(${id}::uuid, ${out && `{${out.join(',')}}`}::uuid[]) c(claim)`)))
      .catch(() => out); // the change is saved already: a look that fails must not lose its answer, so wait on
    if (out && !out.length) return;
    await new Promise((done) => setTimeout(done, every));
  }
}
