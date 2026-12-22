'use client';

import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Download, Eye, EyeOff, Loader2, ShieldAlert, Trash2, Upload } from 'lucide-react';
import { createFileInput, FILE_TYPES, type CreatedFile, type FileEntity, type FileLink, type StoredFile } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@c2b/ui/card';
import { api, ApiFailure } from '@/lib/api';
import { useFeatures } from '@/lib/features';
import { errorMessage } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';

export const ACCEPT = Object.keys(FILE_TYPES).map((e) => `.${e}`).join(',');
export const BLOCKED = {
  virus: 'Blocked: a virus was found in it', type: 'Blocked: its contents do not match its name', size: 'Blocked: it did not arrive whole',
  missing: 'It did not arrive. Delete it and add it again.', unchecked: 'It could not be checked. Delete it and add it again.',
} as const;

export const fileSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
/** The answer is always a download, so the page stays. */
export async function openFile(path: string): Promise<void> {
  window.location.assign((await api<FileLink>(path)).url);
}

/** Sends one file to a record. Answers its id; it can be opened once it was checked. */
export async function uploadFile(entity: FileEntity, recordId: string, file: File): Promise<string> {
  const parsed = createFileInput.safeParse({ id: uuidv7(), entity, recordId, name: file.name, size: file.size });
  if (!parsed.success) throw new Error(parsed.error.issues[0]!.message);
  const again = async <T,>(work: () => Promise<T>): Promise<T> => {
    // The ids make a second try safe; an answer that says no is not tried again.
    try { return await work(); } catch (err) { if (err instanceof ApiFailure && err.status < 500) throw err; return work(); }
  };
  const made = await again(() => api<CreatedFile>('/v1/files', { method: 'POST', body: parsed.data }));
  if (made.upload) {
    const { url, contentType } = made.upload;
    await again(async () => {
      const res = await fetch(url, { method: 'PUT', headers: { 'content-type': contentType }, body: file });
      if (!res.ok) throw new Error('The upload did not go through. Try again.');
    });
  }
  await again(() => api(`/v1/files/${made.file.id}/uploaded`, { method: 'POST' }));
  return made.file.id;
}

/** What went wrong with an upload, in words. */
export const uploadError = (err: unknown): string => (err instanceof TypeError ? 'The upload did not go through. Check your connection.' : err instanceof ApiFailure ? errorMessage(err) : (err as Error).message);

/** The files on a record. Shows nothing while the server has no place to keep files. */
export function FilesPanel(props: { entity: FileEntity; recordId: string; canWrite: boolean; /** The client of a project, who sees what is shared; looks again when it changes. */ clientId?: string | null; /** The record is being saved: its files wait. */ waiting?: boolean; /** Told while files are being sent, shared or deleted. */ onSending?: (sending: boolean) => void }) {
  return useFeatures()?.files ? <Panel {...props} /> : null;
}

function Panel({ entity, recordId, canWrite, clientId = null, waiting = false, onSending }: Parameters<typeof FilesPanel>[0]) {
  const [files, setFiles] = useState<StoredFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** What is being sent now; one at a time, and nothing else is changed meanwhile. */
  const [sending, setSending] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const gen = useRef(0);
  const input = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    const my = ++gen.current;
    try {
      const list = await api<StoredFile[]>(`/v1/files?entity=${entity}&id=${recordId}`);
      if (gen.current === my) { setFiles(list); setLoadError(null); }
    } catch (err) {
      if (gen.current === my) setLoadError(errorMessage(err));
    }
  }, [entity, recordId]);
  useEffect(() => {
    void load();
    return () => { gen.current++; };
  }, [load, clientId]);

  // The check takes a few seconds; look again until every file has been through it.
  const checking = !!files?.some((f) => f.status === 'checking');
  useEffect(() => {
    if (!checking) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    // Four seconds after the last answer, so a slow one is not overtaken by the next question.
    const next = () => { timer = setTimeout(() => void load().then(() => { if (live) next(); }), 4000); };
    next();
    return () => { live = false; clearTimeout(timer); };
  }, [checking, load]);

  useEffect(() => {
    if (!sending) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [sending]);

  async function add(e: ChangeEvent<HTMLInputElement>) {
    const chosen = [...(e.target.files ?? [])];
    e.target.value = ''; // so the same file can be chosen again
    setError(null);
    const failed: string[] = [];
    onSending?.(true);
    for (const [n, file] of chosen.entries()) {
      setSending(chosen.length > 1 ? `${file.name} (${n + 1} of ${chosen.length})` : file.name);
      try {
        await uploadFile(entity, recordId, file);
      } catch (err) {
        failed.push(`${file.name}: ${uploadError(err)}`);
      }
      await load();
    }
    setSending(null);
    onSending?.(false);
    if (failed.length) setError(failed.join('\n'));
  }

  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    onSending?.(true);
    setError(null);
    try { await work(); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); onSending?.(false); }
  }
  const remove = (f: StoredFile) => act(async () => {
    if (!confirm(`Delete ${f.name}? It cannot be brought back.`)) return;
    try { await api(`/v1/files/${f.id}`, { method: 'DELETE' }); } catch (err) { if (!(err instanceof ApiFailure && err.status === 410)) throw err; }
    await load();
  });
  const share = (f: StoredFile) => act(async () => {
    await api(`/v1/files/${f.id}`, { method: 'PATCH', body: f.clientVisible ? { clientVisible: false } : { clientVisible: true, clientId } });
    await load();
  });
  const locked = waiting || busy || sending !== null;
  // While something is being sent, its own line says so.
  const shown = files?.filter((f) => f.status !== 'uploading' || !sending) ?? null;

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle className="text-base">{entity === 'expense' ? 'Receipts' : 'Files'}</CardTitle>
        {canWrite && (
          <>
            <input ref={input} type="file" multiple accept={ACCEPT} className="sr-only" tabIndex={-1} aria-hidden onChange={(e) => void add(e)} />
            <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => input.current?.click()}><Upload /> Add files</Button>
          </>
        )}
      </CardHeader>
      <CardContent className="grid gap-3">
        <p role="status" className="text-sm break-words text-muted-foreground empty:hidden">{sending && `Sending ${sending}…`}</p>
        {error && <p role="alert" className="text-sm break-words whitespace-pre-line text-destructive">{error}</p>}
        {loadError && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{loadError}<Button type="button" size="sm" variant="outline" onClick={() => void load()}>Try again</Button></div>}
        {!shown ? !loadError && <p className="text-sm text-muted-foreground">Loading…</p> : !shown.length ? !sending && <p className="text-sm text-muted-foreground">{canWrite ? 'Nothing here yet. PDF, Word, Excel, images and more, up to 25 MB each.' : 'Nothing here yet.'}</p> : (
          <ul className="divide-y rounded-lg border">
            {shown.map((f) => (
              <li key={f.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                <div className="min-w-0 flex-1 basis-40">
                  <p className="text-sm font-medium break-words">{f.name}</p>
                  {f.status === 'blocked' ? <p className="flex items-center gap-1 text-xs text-destructive"><ShieldAlert aria-hidden className="size-3.5 shrink-0" /> {BLOCKED[f.blockedFor!]}</p>
                    : f.status === 'uploading' ? <p className="text-xs text-muted-foreground">It has not arrived. If nobody is sending it now, delete it and add it again.</p>
                    : f.status === 'checking' ? <p className="flex items-center gap-1 text-xs text-muted-foreground"><Loader2 aria-hidden className="size-3.5 shrink-0 animate-spin" /> Checking for viruses…</p>
                      : <p className="text-xs text-muted-foreground">{[fileSize(f.size), new Date(f.createdAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }), f.clientVisible && 'the client sees it'].filter(Boolean).join(' · ')}</p>}
                </div>
                <div className="flex shrink-0 gap-1">
                  {canWrite && entity === 'project' && f.status === 'ready' && (f.clientVisible || clientId) && (
                    <Button type="button" variant="ghost" size="sm" disabled={locked} aria-label={f.clientVisible ? `Hide ${f.name} from the client` : `Show ${f.name} to the client`} onClick={() => void share(f)}>
                      {f.clientVisible ? <><EyeOff /> Hide</> : <><Eye /> Share</>}
                    </Button>
                  )}
                  {f.status === 'ready' && <Button type="button" variant="ghost" size="icon" disabled={locked} aria-label={`Download ${f.name}`} onClick={() => void act(() => openFile(`/v1/files/${f.id}/link`))}><Download /></Button>}
                  {canWrite && <Button type="button" variant="ghost" size="icon" disabled={locked} aria-label={`Delete ${f.name}`} onClick={() => void remove(f)}><Trash2 /></Button>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
