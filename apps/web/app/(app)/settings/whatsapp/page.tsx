'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createWhatsappTemplateInput, templateBlanks, WHATSAPP_LANGUAGES, type CreateWhatsappTemplateInput, type WhatsappSettings, type WhatsappTemplate } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api } from '@/lib/api';
import { errorMessage, useDirtyGuard, useSave } from '@/lib/save';
import { useSession } from '@/lib/session';
import { LoadingLines } from '../../loading-parts';

const QUALITY = { green: 'Good', yellow: 'Medium: some people blocked or reported you', red: 'Low: Meta may limit how much you can send' };
const STATUS: Record<WhatsappTemplate['status'], string> = { pending: 'Meta is looking at it', approved: 'Approved', rejected: 'Turned down', paused: 'Paused by Meta', disabled: 'Switched off by Meta' };

/** Settings › WhatsApp: the workspace's number, and its templates. */
export default function WhatsappSettingsPage() {
  const { me } = useSession();
  return <WhatsappSettingsView key={me.workspace.id} manage={(me.role === 'owner' || me.role === 'admin')} />;
}

function WhatsappSettingsView({ manage }: { manage: boolean }) {
  const [settings, setSettings] = useState<WhatsappSettings | null>(null);
  const [templates, setTemplates] = useState<WhatsappTemplate[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** Of a change; a refresh that goes well does not take it away. */
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [asked, setAsked] = useState(false);
  const gen = useRef(0);

  const load = useCallback(async (again = false) => {
    const g = ++gen.current;
    setError(null);
    try {
      const [s, t] = await Promise.all([api<WhatsappSettings>('/v1/whatsapp'), api<WhatsappTemplate[]>(`/v1/whatsapp/templates${again ? '?again=true' : ''}`)]);
      if (g !== gen.current) return;
      setSettings(s);
      setTemplates(t);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => {
    void load();
    return () => { gen.current++; };
  }, [load]);
  // Meta is asked in the background; its answer is there a few seconds later.
  useEffect(() => {
    if (!asked) return;
    const timer = setTimeout(() => { setAsked(false); void load(); }, 8000);
    return () => clearTimeout(timer);
  }, [asked, load]);

  async function act(ask: string, work: () => Promise<unknown>) {
    if (!confirm(ask)) return;
    setBusy(true);
    setFailed(null);
    try { await work(); await load(); } catch (err) { setFailed(errorMessage(err)); } finally { setBusy(false); }
  }
  const account = settings?.account;
  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">WhatsApp</h1>
        <p className="text-sm text-muted-foreground">Messages to your business number come into the inbox, and your team answers from there.</p>
      </header>
      {(failed ?? error) && <div role="alert" className="grid gap-2 text-sm text-destructive">{failed ?? error}{!settings && <Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Try again</Button>}</div>}
      {!settings && !error && <LoadingLines />}
      {settings && !settings.signUp && <Alert><AlertTitle>WhatsApp is not set up on this server yet.</AlertTitle></Alert>}
      {account?.broken && <Alert variant="destructive"><AlertTitle>Meta no longer lets us in, so no messages go out. Connect the number again.</AlertTitle></Alert>}
      {settings && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{account ? account.name : 'Your number'}</CardTitle>
            <CardDescription>{account ? account.phone : 'No number is connected.'}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            {account?.quality && <p className="text-sm">Quality at Meta: {QUALITY[account.quality]}</p>}
            {manage ? (
              <div className="flex flex-wrap gap-2">
                {/* A full page load on purpose: that page has its own content policy. */}
                {settings.signUp && <Button asChild variant={account && !account.broken ? 'outline' : 'default'}><a href="/settings/whatsapp/connect">{!account ? 'Connect a number' : account.broken ? 'Connect again' : 'Use another number'}</a></Button>}
                {account && <Button variant="outline" disabled={busy} onClick={() => void act(`Disconnect ${account.phone} from WhatsApp here? New messages stop coming in, and nobody can answer. What is in the inbox stays.`, () => api(`/v1/whatsapp?id=${account.id}&numberId=${account.numberId}`, { method: 'DELETE' }))}>Disconnect</Button>}
              </div>
            ) : <p className="text-sm text-muted-foreground">Only owners and admins can change this.</p>}
          </CardContent>
        </Card>
      )}
      {account && (
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
            <div className="grid gap-1.5">
              <CardTitle className="text-base">Templates</CardTitle>
              <CardDescription>For writing first, or more than 24 hours after someone last wrote. Meta approves each one.</CardDescription>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={asked || account.broken} onClick={() => { setAsked(true); void load(true); }}>{asked ? 'Asking Meta…' : 'Ask Meta again'}</Button>
              {manage && <Button size="sm" disabled={busy || account.broken} onClick={() => setAdding(true)}>New template</Button>}
            </div>
          </CardHeader>
          <CardContent>
            {templates.length === 0 ? <p className="text-sm text-muted-foreground">{account.syncedAt ? 'No templates yet.' : 'Bringing in your templates from Meta…'}</p> : (
              <ul className="divide-y rounded-lg border">
                {templates.map((t) => (
                  <li key={t.id} className="grid gap-2 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 text-sm font-medium break-all">{t.name} <span className="font-normal text-muted-foreground">{WHATSAPP_LANGUAGES[t.language] ?? t.language} · {t.category}</span></span>
                      <span className="flex items-center gap-2">
                        <Badge variant={t.status === 'approved' ? 'secondary' : 'outline'}>{STATUS[t.status]}</Badge>
                        {manage && <Button size="sm" variant="ghost" disabled={busy} aria-label={`Delete ${t.name}, ${t.language}`} onClick={() => void act(`Delete the template ${t.name} at Meta too? Its name cannot be used again for 30 days.`, () => api(`/v1/whatsapp/templates/${t.id}`, { method: 'DELETE' }))}>Delete</Button>}
                      </span>
                    </div>
                    <p className="text-sm break-words whitespace-pre-wrap text-muted-foreground">{t.body}{t.footer && `\n\n${t.footer}`}</p>
                    {t.reason && <p className="text-sm text-destructive">Meta’s reason: {t.reason}</p>}
                    {!t.usable && <p className="text-xs text-muted-foreground">It has parts that cannot be filled in here, such as a picture, so it can only be sent from Meta.</p>}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}
      {adding && <NewTemplateDialog onClose={() => setAdding(false)} onMade={() => { setAdding(false); void load(); }} />}
    </div>
  );
}

function NewTemplateDialog({ onClose, onMade }: { onClose: () => void; onMade: () => void }) {
  const guard = useDirtyGuard(onClose);
  const { error, busy, run } = useSave(createWhatsappTemplateInput);
  const [v, setV] = useState({ name: '', language: 'en', category: 'utility', body: '', footer: '' });
  const [examples, setExamples] = useState<Record<number, string>>({});
  const set = (patch: Partial<typeof v>) => { guard.touch(); setV((x) => ({ ...x, ...patch })); };
  const blanks = templateBlanks(v.body);
  function submit(e: FormEvent) {
    e.preventDefault();
    void run({ ...v, footer: v.footer.trim() || null, examples: blanks.map((n) => examples[n] ?? '') }, async (data: CreateWhatsappTemplateInput) => {
      await api('/v1/whatsapp/templates', { method: 'POST', body: data });
      guard.clean();
      onMade();
    });
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) guard.close(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New template</DialogTitle>
          <DialogDescription>Meta reads it before you can use it. That takes from a few minutes to a day.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <fieldset disabled={busy} className="grid min-w-0 gap-4">
            <Field label="Name" htmlFor="w-name"><Input id="w-name" autoComplete="off" maxLength={100} placeholder="order_ready" value={v.name} onChange={(e) => set({ name: e.target.value.toLowerCase().replace(/[\s-]+/g, '_') })} /></Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Language" htmlFor="w-language"><NativeSelect id="w-language" value={v.language} onChange={(e) => set({ language: e.target.value })}>{Object.entries(WHATSAPP_LANGUAGES).map(([k, name]) => <option key={k} value={k}>{name}</option>)}</NativeSelect></Field>
              <Field label="What it is for" htmlFor="w-category"><NativeSelect id="w-category" value={v.category} onChange={(e) => set({ category: e.target.value })}><option value="utility">Something they asked for or bought</option><option value="marketing">Marketing</option></NativeSelect></Field>
            </div>
            <Field label="Message" htmlFor="w-body"><Textarea id="w-body" rows={5} maxLength={1024} aria-describedby="w-body-help" value={v.body} onChange={(e) => set({ body: e.target.value })} /></Field>
            <p id="w-body-help" className="-mt-2 text-xs text-muted-foreground">Write {'{{1}}'}, {'{{2}}'} and so on where a name or a date goes. You fill those in when you send it.</p>
            {blanks.map((n) => <Field key={n} label={`Example for {{${n}}}`} htmlFor={`w-example-${n}`}><Input id={`w-example-${n}`} autoComplete="off" maxLength={500} value={examples[n] ?? ''} onChange={(e) => { guard.touch(); setExamples((x) => ({ ...x, [n]: e.target.value })); }} /></Field>)}
            <Field label="Last line (optional)" htmlFor="w-footer"><Input id="w-footer" autoComplete="off" maxLength={60} placeholder="Reply STOP to opt out" value={v.footer} onChange={(e) => set({ footer: e.target.value })} /></Field>
          </fieldset>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={guard.close}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? 'Sending to Meta…' : 'Send to Meta'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
