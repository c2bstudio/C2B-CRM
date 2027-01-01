import type { ApiError } from '@c2b/schemas';
import { dropEarly, takeEarly } from './early';
import { OWN_ORIGIN } from './host-page';
import { inTurn, setReach } from './offline';

/** The API's own address, for what other systems call (such as the lead intake URL): it outlives a customer's domain. */
export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
/** At a customer's own domain the API answers under that domain, so the sign-in cookie belongs to it. */
export const AT_CUSTOM_HOST = typeof window !== 'undefined' && !!OWN_ORIGIN && window.location.origin !== OWN_ORIGIN;
/** Where this browser calls the API. */
export const API_BASE = AT_CUSTOM_HOST ? '/api' : API_URL;

setReach(() => fetch(`${API_BASE}/health`, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(5000) }));

export class ApiFailure extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    /** Anything else the server put in the error, such as the id of a record that already exists. */
    public readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
  }
}

/** The workspace this tab shows, set by SessionProvider. Sent so the API refuses requests meant for another one. */
let shownWorkspace: string | null = null;
export const setShownWorkspace = (id: string | null) => { shownWorkspace = id; };
/** Whose tab it is. Sent too: someone else may have signed in since, with changes of this person still waiting. */
let shownPerson: string | null = null;
export const setShownPerson = (id: string) => { shownPerson = id; };

interface Init { method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal }

/** Calls the API with the session cookie. Throws ApiFailure with the server's message. */
export async function api<T>(path: string, init: Init = {}): Promise<T> {
  const res = await ask(path, init);
  return res.status === 204 ? (undefined as T) : ((await res.json().catch((err: unknown) => { if (init.signal?.aborted) throw err; return {}; })) as T);
}

/** Calls the API for a file and saves it through the browser. */
export async function download(path: string, name: string, init: Init = {}): Promise<void> {
  const url = URL.createObjectURL(await (await ask(path, init)).blob());
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function ask(path: string, init: Init): Promise<Response> {
  const headers: Record<string, string> = { ...init.headers };
  if (init.body) headers['content-type'] = 'application/json';
  if (shownWorkspace) headers['x-workspace-id'] = shownWorkspace;
  if (shownPerson) headers['x-user-id'] = shownPerson;
  // The workspace and person above are those the change was made by, however long it waits. Never replay sign-out against a replacement session.
  const reads = !init.method || init.method === 'GET';
  if (!reads) dropEarly();
  const send = () => fetch(`${API_BASE}${path}`, {
    method: init.method ?? 'GET',
    credentials: 'include',
    headers,
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: init.signal,
  });
  const res = (reads && !init.headers && !init.signal && await takeEarly(path, shownWorkspace, shownPerson))
    || await (reads || path === '/v1/auth/sign-out' ? send() : inTurn(send, init.signal));
  if (!res.ok) {
    const err = ((await res.json().catch((e: unknown) => { if (init.signal?.aborted) throw e; return {}; })) as Partial<ApiError>).error ?? { code: 'error', message: 'Something went wrong' };
    // Another tab moved the session: show this tab the workspace it is really in.
    if (res.status === 409 && err.code === 'workspace_changed') window.location.reload();
    const { code, message, ...details } = err as typeof err & Record<string, unknown>;
    throw new ApiFailure(res.status, code, message, details);
  }
  return res;
}

/** Creates a record under the id we made. When an earlier try with other values was saved but its answer was lost, gives that one. */
export async function create<T>(path: string, body: { id?: string; [field: string]: unknown }): Promise<T> {
  try {
    return await api<T>(path, { method: 'POST', body });
  } catch (err) {
    if (err instanceof ApiFailure && err.code === 'id_reused') return api<T>(`${path}/${body.id}`);
    throw err;
  }
}

/**
 * Follows a live stream until it ends or `signal` stops it, calling onEvent for
 * each event. Read with fetch, as EventSource cannot send our headers.
 */
export async function follow(path: string, onEvent: () => void, signal: AbortSignal, headers: Record<string, string> = {}): Promise<void> {
  const res = await fetch(`${API_BASE}${path}`, { credentials: 'include', signal, headers: { ...headers, ...(shownWorkspace && { 'x-workspace-id': shownWorkspace }) } });
  if (!res.ok || !res.body) throw new ApiFailure(res.status, 'stream', 'Live updates are off');
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const events = (text + value).split('\n\n');
    text = events.pop()!;
    for (const e of events) if (e.includes('data: {')) onEvent();
  }
}
