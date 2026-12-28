import type { FastifyRequest } from 'fastify';
import { sql, type Tx } from '@c2b/db';
import type { Config } from '../config.js';
import { rows } from '../auth/auth.service.js';

/**
 * The customer's domain a page was opened at, as our web server says. It is only ever
 * used to refuse more (a page that does not belong there), so a forged one gains nothing.
 */
export function askedHost(req: FastifyRequest): string | null {
  const host = req.headers['x-crm-host'];
  return typeof host === 'string' && /^[a-z0-9.-]{3,190}$/.test(host) ? host : null;
}

/** Where links for this workspace lead: its agency's own domain while that works, else ours. */
export async function webOrigin(tx: Tx, config: Config, workspaceId: string): Promise<string> {
  const [r] = rows<{ host: string | null }>(await tx.execute(sql`select workspace_host(${workspaceId}::uuid) as host`));
  return r?.host ? `https://${r.host}` : config.WEB_ORIGIN;
}

/** False when someone else's private link is opened under this domain. */
export async function linkBelongs(tx: Tx, host: string | null, sha256: Buffer): Promise<boolean> {
  if (!host) return true;
  const [r] = rows<{ ok: boolean }>(await tx.execute(sql`select host_speaks_for_link(${host}, ${sha256}) as ok`));
  return r!.ok;
}
