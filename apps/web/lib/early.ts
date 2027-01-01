import type { LeadStatus } from '@c2b/schemas';
import { LAST_SHOWN, lastShown, SIGNED_IN } from './signed-in';

/**
 * Asks for who is signed in and for the first data of a screen while its
 * scripts still load, so the two waits overlap. api() takes the answer when it
 * comes to the same question; whatever does not fit is asked for as usual.
 */
interface Early { at: number; /** Who was shown last when it asked. */ last: string; got: Record<string, { ws: string | null; person: string | null; res: Promise<Response | null> } | undefined> }
declare global { interface Window { c2bEarly?: Early } }

const LEAD_COLUMNS = ['new', 'contacted', 'qualified', 'unqualified', 'converted'] satisfies LeadStatus[];
/** What each screen asks for first when nothing is searched. Exactly the address the screen uses, or it is asked for twice. */
const LISTS: Record<string, string[]> = {
  '/': ['reports/home', 'tasks/counts', 'members', 'profile'],
  '/leads': LEAD_COLUMNS.map((s) => `leads?status=${s}&limit=30`),
  '/deals': ['pipelines', 'members'],
  '/contacts': ['contacts?limit=50', 'members'],
  '/companies': ['companies?limit=50', 'members'],
  '/proposals': ['quotes?limit=50'],
  '/contracts': ['contracts?limit=50'],
  '/projects': ['projects?limit=50'],
  '/invoices': ['invoices?limit=50'],
  '/retainers': ['retainers'],
  '/campaigns': ['campaigns'],
  '/workflows': ['workflows'],
};
/** The screen of one record, by the first part of its address. */
const RECORDS: Record<string, string> = {
  leads: 'leads', contacts: 'contacts', companies: 'companies', proposals: 'quotes', contracts: 'contracts',
  projects: 'projects', invoices: 'invoices', retainers: 'retainers', campaigns: 'campaigns', workflows: 'workflows',
};
/** An answer older than this is asked for again. */
const FRESH = 10_000;

/** The script that asks, public/early.js. Another number when it changes: browsers keep it for a day. */
export const EARLY_SCRIPT = '/early.js?v=2';
/** What it needs to know, as the text of an attribute. */
export const earlyAsk = (api: string, own: string | null) => JSON.stringify({ api, own, signedIn: SIGNED_IN, lastShown: LAST_SHOWN, lists: LISTS, records: RECORDS });

/** The early answer to this question, once, when it was asked for the workspace on screen and by the person it is shown to. */
export function takeEarly(path: string, ws: string | null, person: string | null): Promise<Response | null> | null {
  const early = typeof window === 'undefined' ? undefined : window.c2bEarly;
  const hit = early && Object.hasOwn(early.got, path) ? early.got[path] : undefined;
  if (!early || !hit) return null;
  delete early.got[path];
  // Another tab signed out, or someone else in, since.
  if (lastShown() !== early.last) return null;
  if (hit.ws !== ws || hit.person !== person || Date.now() - early.at >= FRESH) return null;
  // Looked at again when it arrives: the session can change while it is on its way.
  return hit.res.then((res) => (window.c2bEarly === early && lastShown() === early.last ? res : null));
}

/** After any change, signing in and out included, what was asked before it may no longer be true. */
export function dropEarly(): void {
  if (typeof window !== 'undefined') delete window.c2bEarly;
}
