'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { RefreshCw, Sheet } from 'lucide-react';
import { sheetConnectionInput, type SheetConnection, type SheetSyncResult } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { api, ApiFailure } from '@/lib/api';
import { useSession } from '@/lib/session';
import { LoadingLines } from '../../loading-parts';

const message = (err: unknown) => (err instanceof ApiFailure ? err.message : 'Could not reach the server');

const syncSummary = (r: SheetSyncResult) =>
  `${r.rows} ${r.rows === 1 ? 'row' : 'rows'} read · ${r.created} new ${r.created === 1 ? 'lead' : 'leads'} · ${r.pushed} ${r.pushed === 1 ? 'status' : 'statuses'} written back`;

/** Owners and admins connect the Google Sheet the website fills, through its Apps Script web app. */
export default function SheetPage() {
  const { me } = useSession();
  const manage = me.role === 'owner' || me.role === 'admin';
  const [conn, setConn] = useState<SheetConnection | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SheetSyncResult | null>(null);
  const [busy, setBusy] = useState<'save' | 'sync' | 'remove' | null>(null);
  const [editing, setEditing] = useState(false);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);

  const load = useCallback(async () => {
    try {
      const { connection } = await api<{ connection: SheetConnection | null }>('/v1/sheet-sync');
      if (here.current) setConn(connection);
    } catch (err) {
      if (here.current) setError(message(err));
    }
  }, []);
  useEffect(() => { if (manage) void load(); }, [manage, load]);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setResult(null);
    const parsed = sheetConnectionInput.safeParse(Object.fromEntries(new FormData(e.currentTarget)));
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the form');
    setBusy('save');
    try {
      const saved = await api<SheetConnection>('/v1/sheet-sync', { method: 'PUT', body: parsed.data });
      if (here.current) { setConn(saved); setEditing(false); }
    } catch (err) {
      if (here.current) setError(message(err));
    } finally {
      if (here.current) setBusy(null);
    }
  }

  async function sync() {
    if (busy) return;
    setError(null);
    setBusy('sync');
    try {
      const r = await api<SheetSyncResult>('/v1/sheet-sync/run', { method: 'POST' });
      if (here.current) setResult(r);
    } catch (err) {
      if (here.current) setError(message(err));
    } finally {
      await load();
      if (here.current) setBusy(null);
    }
  }

  async function disconnect() {
    if (busy || !confirm('Disconnect the Google Sheet? Leads already brought in stay; new rows stop coming in.')) return;
    setError(null);
    setBusy('remove');
    try {
      await api('/v1/sheet-sync', { method: 'DELETE' });
      if (here.current) { setConn(null); setResult(null); }
    } catch (err) {
      if (here.current) setError(message(err));
    } finally {
      if (here.current) setBusy(null);
    }
  }

  return (
    <div className="grid gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Google Sheet</h1>
        <p className="text-sm text-muted-foreground">Bring your website&apos;s Leads sheet into {me.workspace.name}, and keep each lead&apos;s status in step with it.</p>
      </header>

      {!manage ? (
        <Alert><AlertTitle>Only owners and admins connect a sheet.</AlertTitle></Alert>
      ) : (
        <>
          {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}
          {conn === undefined && !error && <LoadingLines />}

          {conn && !editing && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <Sheet className="size-4" aria-hidden /> Leads sheet
                  {conn.lastError || conn.stopped ? <Badge variant="outline">Needs attention</Badge> : <Badge variant="success">Connected</Badge>}
                </CardTitle>
                <CardDescription className="break-all font-mono text-xs">{conn.url}</CardDescription>
              </CardHeader>
              <CardContent className="grid gap-4 text-sm">
                <p className="text-muted-foreground">
                  New rows come in every 5 minutes. When you change a lead&apos;s status here, the sheet is updated within seconds, so the script stops its follow-up email.
                </p>
                <p>
                  {conn.lastSyncAt ? <>Last sync {new Date(conn.lastSyncAt).toLocaleString()}{conn.lastError ? '' : ` · ${conn.lastCreated ?? 0} new`}</> : 'Not synced yet'}
                </p>
                {conn.stopped && <Alert variant="destructive"><AlertTitle>New rows no longer come in by themselves</AlertTitle><AlertDescription>Whoever connected this sheet is no longer an owner or admin here. Choose Change and connect it again to go on.</AlertDescription></Alert>}
                {conn.lastError && <Alert variant="destructive"><AlertTitle>The last sync stopped</AlertTitle><AlertDescription>{conn.lastError}</AlertDescription></Alert>}
                {result && (
                  <Alert>
                    <AlertTitle>{syncSummary(result)}</AlertTitle>
                    {result.failed.length > 0 && (
                      <AlertDescription>
                        <ul className="list-disc pl-4">
                          {result.failed.slice(0, 20).map((f) => <li key={f.row}>Row {f.row}: {f.reason}</li>)}
                        </ul>
                        {result.failed.length > 20 && <span>and {result.failed.length - 20} more</span>}
                      </AlertDescription>
                    )}
                  </Alert>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button onClick={() => void sync()} disabled={busy !== null}><RefreshCw className={busy === 'sync' ? 'animate-spin' : undefined} /> {busy === 'sync' ? 'Syncing…' : 'Sync now'}</Button>
                  <Button variant="outline" onClick={() => { setEditing(true); setResult(null); }} disabled={busy !== null}>Change</Button>
                  <Button variant="ghost" onClick={() => void disconnect()} disabled={busy !== null}>Disconnect</Button>
                </div>
              </CardContent>
            </Card>
          )}

          {(conn === null || editing) && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">{editing ? 'Change the connection' : 'Connect your Leads sheet'}</CardTitle>
                <CardDescription>The CRM checks the script answers before saving. The secret is stored encrypted and never shown again.</CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={save} noValidate className="grid gap-4">
                  <Field label="Web app URL" htmlFor="sheet-url">
                    <Input id="sheet-url" name="url" autoComplete="off" defaultValue={conn?.url ?? ''} placeholder="https://script.google.com/macros/s/…/exec" />
                  </Field>
                  <Field label="Sync secret (CRM_SYNC_SECRET)" htmlFor="sheet-secret">
                    <Input id="sheet-secret" name="secret" type="password" autoComplete="off" maxLength={200} />
                  </Field>
                  <div className="flex gap-2">
                    <Button type="submit" disabled={busy !== null}>{busy === 'save' ? 'Checking…' : 'Connect'}</Button>
                    {editing && <Button type="button" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>}
                  </div>
                </form>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Set up the script</CardTitle>
              <CardDescription>Once, in the Apps Script attached to your Leads sheet.</CardDescription>
            </CardHeader>
            <CardContent>
              <ol className="grid list-decimal gap-2 pl-5 text-sm">
                <li>Paste the latest <span className="font-mono text-xs">Code.gs</span> from <span className="font-mono text-xs">automations/google-apps-script</span> and save.</li>
                <li>Project Settings › Script Properties: add <span className="font-mono text-xs">CRM_SYNC_SECRET</span> with a long random value (keep it apart from <span className="font-mono text-xs">WEBHOOK_SECRET</span>).</li>
                <li>Deploy › Manage deployments › edit your Web app › Version: <em>New version</em> › Deploy. The URL stays the same.</li>
                <li>Paste that URL and the secret above.</li>
              </ol>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
