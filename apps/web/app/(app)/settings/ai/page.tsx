'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { changeAiInput, type AiSettings, type ChangeAiInput } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { api } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { errorMessage, SavedNote, useSave, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';

/** Settings › Assistant: on or off, and how much of it a month. */
export default function AiSettingsPage() {
  const { me } = useSession();
  return <AiSettingsView key={me.workspace.id} manage={me.role === 'owner' || me.role === 'admin'} />;
}

function AiSettingsView({ manage }: { manage: boolean }) {
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const gen = useRef(0);
  const load = useCallback(async () => {
    const g = ++gen.current;
    setError(null);
    try {
      const s = await api<AiSettings>('/v1/ai');
      if (g === gen.current) setSettings(s);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => {
    void load();
    return () => { gen.current++; };
  }, [load]);
  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Assistant</h1>
        <p className="text-sm text-muted-foreground">Drafts answers in the inbox, sums up conversations and records, and suggests lead scores.</p>
      </header>
      {error && <div role="alert" className="grid gap-2 text-sm text-destructive">{error}<Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Try again</Button></div>}
      {!settings && !error && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
      {settings && !settings.on && <Alert><AlertTitle>The assistant is not set up on this server yet.</AlertTitle></Alert>}
      {settings?.on && (
        <>
          {!settings.answering && <Alert><AlertTitle>The assistant does not answer right now, so its buttons are switched off. They work again by themselves.</AlertTitle></Alert>}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Use in this workspace</CardTitle>
              <CardDescription>Each answer costs {formatMoney(settings.pricePaise, 'INR')} from your <Link href="/settings/billing" className="underline">wallet</Link>. You do not pay when there is no answer.</CardDescription>
            </CardHeader>
            <CardContent>
              {manage ? <AiForm settings={settings} onSaved={setSettings} /> : <p className="text-sm">{settings.enabled ? 'It is on.' : 'It is off.'} Only owners and admins can change this.</p>}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-base">What it reads, and what it may do</CardTitle></CardHeader>
            <CardContent>
              <ul className="grid list-disc gap-2 pl-5 text-sm">
                <li>It reads only the conversation, lead or contact someone presses a button on: names, details, notes, tasks and messages. It does not get the email address and phone number fields, but what people wrote in messages and notes goes along as it is.</li>
                <li>For the items of a proposal it reads your description, the title, the client’s name, and the items and prices of your last 20 sent proposals. When it finds no price there, it leaves it blank.</li>
                <li>That text goes to Anthropic, the company behind the Claude models, outside India. Its business terms say it does not train models on it. It keeps it for 30 days for safety checks, and for up to 2 years when its checks flag something. Mention this in your privacy notice.</li>
                <li>It never sends, saves or deletes anything. Someone on your team reads each answer and decides.</li>
                <li>We keep who asked for what and when, not the words.</li>
              </ul>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}

function AiForm({ settings, onSaved }: { settings: AiSettings; onSaved: (s: AiSettings) => void }) {
  const { error, busy, done, run } = useSave(changeAiInput);
  const [enabled, setEnabled] = useState(settings.enabled);
  const [limit, setLimit] = useState(String(settings.monthlyLimit));
  const dirty = enabled !== settings.enabled || limit !== String(settings.monthlyLimit);
  useUnloadWarning(dirty);
  function submit(e: FormEvent) {
    e.preventDefault();
    void run({ enabled, monthlyLimit: limit.trim() === '' ? undefined : Number(limit), was: { enabled: settings.enabled, monthlyLimit: settings.monthlyLimit } }, async (data: ChangeAiInput) => {
      const s = await api<AiSettings>('/v1/ai', { method: 'PUT', body: data });
      setLimit(String(s.monthlyLimit));
      onSaved(s);
    });
  }
  return (
    <form onSubmit={submit} noValidate className="grid max-w-md gap-4">
      <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" className="size-4 accent-primary" checked={enabled} disabled={busy} onChange={(e) => setEnabled(e.target.checked)} /> The assistant is on</label>
      <Field label="Answers a month" htmlFor="ai-limit" hint={`${settings.usedThisMonth} used this month. That is at most ${formatMoney((Number(limit) || 0) * settings.pricePaise, 'INR')} a month.`}>
        <Input id="ai-limit" type="number" min={1} max={100000} step={1} inputMode="numeric" value={limit} disabled={busy} onChange={(e) => setLimit(e.target.value)} />
      </Field>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center gap-3"><Button type="submit" disabled={busy || !dirty}>{busy ? 'Saving…' : 'Save'}</Button><SavedNote show={done} /></div>
    </form>
  );
}
