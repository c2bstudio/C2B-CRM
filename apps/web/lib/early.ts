import type { LeadStatus } from '@c2b/schemas';
import { SIGNED_IN, WORKSPACE } from './signed-in';

/**
 * Asks for who is signed in and for the first data of a screen while its
 * scripts still load, so the two waits overlap. api() takes the answer when it
 * comes to the same question; whatever does not fit is asked for as usual.
 */
interface Early { at: number; got: Record<string, { ws: string | null; res: Promise<Response | null> } | undefined> }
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

/** Runs in the page before any other script. The workspace is the one this browser showed last; the API refuses it when that has changed. */
export const startEarly = (api: string, own: string | null) => `(function(){try{
if(!/(?:^|; )${SIGNED_IN}=1/.test(document.cookie))return;
var own=${JSON.stringify(own)},base=own&&location.origin!==own?'/api':${JSON.stringify(api)},ws=localStorage.getItem('${WORKSPACE}'),got={};
window.c2bEarly={at:Date.now(),got:got};
function ask(path,ws){got[path]={ws:ws,res:fetch(base+path,{credentials:'include',headers:ws?{'x-workspace-id':ws}:{}}).then(function(r){return r.ok?r:null},function(){return null})}}
ask('/v1/auth/me',null);
if(!ws)return;
var lists=${JSON.stringify(LISTS)},records=${JSON.stringify(RECORDS)},at=location.pathname,one=/^\\/([a-z]+)\\/([0-9a-fA-F-]{36})$/.exec(at);
if(one&&Object.hasOwn(records,one[1]))ask('/v1/'+records[one[1]]+'/'+one[2],ws);
else if(!location.search&&Object.hasOwn(lists,at))lists[at].forEach(function(p){ask('/v1/'+p,ws)});
}catch(e){}})()`.replace(/</g, '\\u003c');

/** The early answer to this question, once, when it was asked for the workspace on screen. */
export function takeEarly(path: string, ws: string | null): Promise<Response | null> | null {
  const early = typeof window === 'undefined' ? undefined : window.c2bEarly;
  const hit = early && Object.hasOwn(early.got, path) ? early.got[path] : undefined;
  if (!early || !hit) return null;
  delete early.got[path];
  return hit.ws === ws && Date.now() - early.at < FRESH ? hit.res : null;
}

/** After any change, signing in and out included, what was asked before it may no longer be true. */
export function dropEarly(): void {
  if (typeof window !== 'undefined') delete window.c2bEarly;
}
