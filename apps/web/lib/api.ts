import type { ApiError } from '@c2b/schemas';

const BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
/** Where the API is reached, for addresses shown to people (such as the lead intake URL). */
export const API_URL = BASE;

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

/** Calls the API with the session cookie. Throws ApiFailure with the server's message. */
export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (init.body) headers['content-type'] = 'application/json';
  if (shownWorkspace) headers['x-workspace-id'] = shownWorkspace;
  const res = await fetch(`${BASE}${path}`, {
    method: init.method ?? 'GET',
    credentials: 'include',
    headers,
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => ({}))) as T | ApiError;
  if (!res.ok) {
    const err = (data as ApiError).error ?? { code: 'error', message: 'Something went wrong' };
    // Another tab moved the session: show this tab the workspace it is really in.
    if (res.status === 409 && err.code === 'workspace_changed') window.location.reload();
    const { code, message, ...details } = err as typeof err & Record<string, unknown>;
    throw new ApiFailure(res.status, code, message, details);
  }
  return data as T;
}
