'use client';

import { useState, type FormEvent } from 'react';
import { mfaCodeInput, phone as phoneInput } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { api, ApiFailure } from '@/lib/api';

const message = (err: unknown) => (err instanceof ApiFailure ? err.message : 'Could not reach the server');

/** Turning on codes by WhatsApp: the number first, then the code it got. */
export function WhatsappCodes({ onDone, disabled, onBusy }: { onDone: (recoveryCodes: string[]) => Promise<void>; disabled: boolean; onBusy: (busy: boolean) => void }) {
  const [number, setNumber] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(e: FormEvent, work: () => Promise<void>) {
    e.preventDefault();
    if (busy || disabled) return;
    setError(null);
    setBusy(true);
    onBusy(true);
    try { await work(); } catch (err) { setError(message(err)); } finally { setBusy(false); onBusy(false); }
  }

  const send = (e: FormEvent) => {
    const parsed = phoneInput.safeParse(number);
    if (!parsed.success) { e.preventDefault(); return setError(parsed.error.issues[0]?.message ?? 'Check the number'); }
    return run(e, async () => {
      try {
        await api('/v1/auth/2fa/phone', { method: 'POST', body: { phone: parsed.data } });
      } catch (err) {
        // The existing code is still valid within the cooldown: open code entry so it can be entered.
        if (!(err instanceof ApiFailure) || err.code !== 'code_wait') throw err;
      }
      setCode('');
      setSentTo(parsed.data);
    });
  };
  const turnOn = (e: FormEvent) => {
    const parsed = mfaCodeInput.safeParse({ code });
    if (!parsed.success) { e.preventDefault(); return setError(parsed.error.issues[0]?.message ?? 'Enter the code'); }
    return run(e, async () => {
      const { recoveryCodes } = await api<{ recoveryCodes: string[] }>('/v1/auth/2fa/phone/enable', { method: 'POST', body: parsed.data });
      await onDone(recoveryCodes);
    });
  };

  if (sentTo) {
    return (
      <form method="post" onSubmit={(e) => void turnOn(e)} noValidate className="flex flex-wrap items-start gap-2 [&>button]:mt-5.5">
        <Field label={`Code sent on WhatsApp to ${sentTo}`} htmlFor="whatsapp-code" error={error}>
          <Input id="whatsapp-code" value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus className="w-32 font-mono tracking-widest" />
        </Field>
        <Button type="submit" disabled={busy || disabled}>{busy ? 'Checking…' : 'Turn on'}</Button>
        <Button type="button" variant="outline" disabled={busy || disabled} onClick={() => { setSentTo(null); setError(null); }}>Change number</Button>
      </form>
    );
  }
  return (
    <form method="post" onSubmit={(e) => void send(e)} noValidate className="flex flex-wrap items-start gap-2 [&>button]:mt-5.5">
      <Field label="Or get the codes on WhatsApp" htmlFor="whatsapp-number" error={error} hint="Your number with its country code">
        <Input id="whatsapp-number" type="tel" value={number} onChange={(e) => setNumber(e.target.value)} autoComplete="tel" maxLength={25} placeholder="+91 98000 00000" className="w-56" />
      </Field>
      <Button type="submit" variant="outline" disabled={busy || disabled}>{busy ? 'Sending…' : 'Send a code'}</Button>
    </form>
  );
}

/** For someone who uses WhatsApp codes and needs one now. `ask` sends it. */
export function SendCode({ ask, label = 'Send me a code', disabled = false, onBusy }: { ask: () => Promise<unknown>; label?: string; disabled?: boolean; onBusy?: (busy: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  async function send() {
    setBusy(true);
    onBusy?.(true);
    setNote(null);
    try {
      await ask();
      setNote({ text: 'Sent. It can take a few seconds to arrive.', bad: false });
    } catch (err) {
      setNote({ text: message(err), bad: true });
    } finally {
      setBusy(false);
      onBusy?.(false);
    }
  }
  return (
    <div className="grid justify-items-start gap-2">
      <Button type="button" variant="outline" size="sm" disabled={busy || disabled} onClick={() => void send()}>{busy ? 'Sending…' : label}</Button>
      <p role="status" className={note?.bad ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>{note?.text}</p>
    </div>
  );
}
