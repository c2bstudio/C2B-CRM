'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { CheckCircle2 } from 'lucide-react';
import type { FormReceipt, PublicForm, PublicFormField } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { BOT_CHECK, BotCheck } from '../bot-check';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';
import { attribution } from './visitor';

/** `next` is set on a landing page: where the visitor goes after sending, or null to thank them there. */
export function VisitorForm({ id, next }: { id: string; next?: string | null }) {
  const Heading = next === undefined ? 'h1' : 'h2';
  const [form, setForm] = useState<PublicForm | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [error, setError] = useState<{ field: string | null; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [thanks, setThanks] = useState<string | null>(null);
  const [turnstile, setTurnstile] = useState('');
  const [checkFailed, setCheckFailed] = useState(false);
  const [round, setRound] = useState(0);
  /** One id for the same answers across tries, so a lost reply never makes a second lead; corrected answers are a new send. */
  const sending = useRef<{ id: string; answers: string }>(undefined);
  const done = useRef<HTMLDivElement>(null);
  const uid = useId(); // a page can hold two forms

  useEffect(() => {
    let live = true;
    api<PublicForm>(`/v1/public-forms/${encodeURIComponent(id)}`).then((f) => { if (live) setForm(f); }, (err) => { if (live) setFailed(errorMessage(err)); });
    return () => { live = false; };
  }, [id]);
  useEffect(() => { if (thanks) done.current?.focus(); }, [thanks]);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !form) return;
    // When the check cannot load, the server decides: it lets the enquiry through while Cloudflare is down.
    if (BOT_CHECK && !turnstile && !checkFailed) return setError({ field: null, text: 'Wait for the check that you are a person, then try again.' });
    setBusy(true);
    setError(null);
    const data = new FormData(e.currentTarget);
    const homepage = String(data.get('homepage') ?? '');
    const values = Object.fromEntries(form.fields.map((f) => [f.target, String(data.get(f.target) ?? '')]).filter(([, v]) => v));
    const answers = JSON.stringify(Object.entries(values).sort()); // the order of the questions does not matter
    if (sending.current?.answers !== answers) sending.current = { id: uuidv7(), answers };
    try {
      const receipt = await api<FormReceipt>(`/v1/public-forms/${form.id}/submissions`, {
        method: 'POST', body: { id: sending.current.id, started: form.started, values, attribution: attribution(), ...(homepage && { homepage }), ...(turnstile && { turnstile }) },
      });
      if (next) return window.location.assign(next);
      // The whole page moves on, not just the frame.
      if (next === undefined && receipt.redirectUrl) window.open(receipt.redirectUrl, '_top');
      setThanks(receipt.thankYou);
    } catch (err) {
      const field = err instanceof ApiFailure && typeof err.details.field === 'string' ? err.details.field : null;
      if (err instanceof ApiFailure && err.code === 'form_stale') {
        // The questions as they are now; answers to the ones that stayed are kept.
        await api<PublicForm>(`/v1/public-forms/${encodeURIComponent(id)}`).then(setForm, () => {});
      }
      setError({ field, text: errorMessage(err) });
      setRound((n) => n + 1); // a check counts once
      if (field) document.getElementById(`${uid}-${field}`)?.focus();
    } finally {
      setBusy(false);
    }
  }

  if (failed) return <p role="alert" className="text-center text-muted-foreground">{failed}</p>;
  if (!form) return <p className="text-center text-muted-foreground">Loading…</p>;
  if (thanks) {
    return (
      <div ref={done} tabIndex={-1} role="status" className="grid justify-items-center gap-3 py-8 text-center outline-none">
        <CheckCircle2 className="size-8 text-success" aria-hidden />
        <p className="whitespace-pre-line">{thanks}</p>
      </div>
    );
  }
  const known = error?.field && form.fields.some((f) => f.target === error.field);
  return (
    <form onSubmit={onSubmit} noValidate className="grid gap-4">
      <header>
        <Heading className="text-xl font-semibold break-words">{form.name}</Heading>
        {next === undefined && <p className="text-sm text-muted-foreground">{form.businessName}</p>}
      </header>
      {form.fields.map((f) => <Answer key={f.target} id={`${uid}-${f.target}`} field={f} error={error?.field === f.target ? error.text : null} />)}
      {/* Hidden from people and screen readers; bots fill it in. */}
      <div aria-hidden className="absolute -left-[9999px]"><label>Homepage<input name="homepage" tabIndex={-1} autoComplete="off" maxLength={500} /></label></div>
      <BotCheck key={round} onToken={setTurnstile} onFailed={setCheckFailed} />
      {error && !known && <p role="alert" className="text-sm text-destructive">{error.text}</p>}
      <Button type="submit" disabled={busy} className="w-full sm:w-fit">{busy ? 'Sending…' : form.buttonLabel}</Button>
    </form>
  );
}

const AUTOFILL: Record<string, string> = { name: 'name', email: 'email', phone: 'tel', company: 'organization', websiteUrl: 'url' };

function Answer({ id, field: f, error }: { id: string; field: PublicFormField; error: string | null }) {
  const label = f.required ? `${f.label} *` : f.label;
  if (f.type === 'checkbox') {
    return (
      <div className="grid gap-1">
        <label htmlFor={id} className="flex items-start gap-2 text-sm">
          <input id={id} type="checkbox" name={f.target} value="true" aria-required={f.required} aria-invalid={!!error} aria-describedby={error ? `${id}-error` : undefined} className="mt-0.5 size-4 shrink-0" />
          <span className="break-words">{label}</span>
        </label>
        {error && <p id={`${id}-error`} role="alert" className="text-sm text-destructive">{error}</p>}
      </div>
    );
  }
  const same = { id, name: f.target, 'aria-required': f.required };
  return (
    <Field label={label} htmlFor={id} error={error}>
      {f.type === 'long' ? <Textarea {...same} rows={4} maxLength={f.max} />
        : f.type === 'select' ? <NativeSelect {...same} defaultValue=""><option value="">Choose…</option>{f.options.map((o) => <option key={o} value={o}>{o}</option>)}</NativeSelect>
          : <Input {...same} maxLength={f.max} autoComplete={AUTOFILL[f.target] ?? 'off'}
              type={f.type === 'email' ? 'email' : f.type === 'phone' ? 'tel' : f.type === 'date' ? 'date' : 'text'} inputMode={f.type === 'number' ? 'decimal' : undefined} />}
    </Field>
  );
}
