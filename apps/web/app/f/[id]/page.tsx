'use client';

import { useParams } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CheckCircle2 } from 'lucide-react';
import type { FormReceipt, PublicForm, PublicFormField } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';

/** The campaign, from this page's address: the embed script passes on the outer page's. */
function attribution() {
  const q = new URLSearchParams(window.location.search);
  const got = {
    utm_source: q.get('utm_source'), utm_medium: q.get('utm_medium'), utm_campaign: q.get('utm_campaign'), utm_term: q.get('utm_term'),
    landingPage: q.get('landing'), referrer: q.get('referrer'),
  };
  return Object.fromEntries(Object.entries(got).filter(([, v]) => v));
}

/** /f/:id, a workspace's form for its visitors: on its own, or in a frame on their website. */
export default function FormPage() {
  const { id } = useParams<{ id: string }>();
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    if (window.parent === window || !root.current) return;
    // Plain white sits better on most websites than the app's own background.
    document.body.style.background = '#fff';
    // Any site may frame this page, and a height gives nothing away.
    const tell = new ResizeObserver(() => { if (root.current) window.parent.postMessage({ c2bFormHeight: root.current.offsetHeight }, '*'); });
    tell.observe(root.current);
    return () => tell.disconnect();
  }, []);
  return <main ref={root} className="mx-auto w-full max-w-xl p-4 sm:p-6"><VisitorForm key={id} id={id} /></main>;
}

function VisitorForm({ id }: { id: string }) {
  const [form, setForm] = useState<PublicForm | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [error, setError] = useState<{ field: string | null; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [thanks, setThanks] = useState<string | null>(null);
  /** One id for the same answers across tries, so a lost reply never makes a second lead; corrected answers are a new send. */
  const sending = useRef<{ id: string; answers: string }>(undefined);
  const done = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    api<PublicForm>(`/v1/public-forms/${encodeURIComponent(id)}`).then((f) => { if (live) setForm(f); }, (err) => { if (live) setFailed(errorMessage(err)); });
    return () => { live = false; };
  }, [id]);
  useEffect(() => { if (thanks) done.current?.focus(); }, [thanks]);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !form) return;
    setBusy(true);
    setError(null);
    const data = new FormData(e.currentTarget);
    const homepage = String(data.get('homepage') ?? '');
    const values = Object.fromEntries(form.fields.map((f) => [f.target, String(data.get(f.target) ?? '')]).filter(([, v]) => v));
    const answers = JSON.stringify(Object.entries(values).sort()); // the order of the questions does not matter
    if (sending.current?.answers !== answers) sending.current = { id: uuidv7(), answers };
    try {
      const receipt = await api<FormReceipt>(`/v1/public-forms/${form.id}/submissions`, {
        method: 'POST', body: { id: sending.current.id, started: form.started, values, attribution: attribution(), ...(homepage && { homepage }) },
      });
      // The whole page moves on, not just the frame.
      if (receipt.redirectUrl) window.open(receipt.redirectUrl, '_top');
      setThanks(receipt.thankYou);
    } catch (err) {
      const field = err instanceof ApiFailure && typeof err.details.field === 'string' ? err.details.field : null;
      if (err instanceof ApiFailure && err.code === 'form_stale') {
        // The questions as they are now; answers to the ones that stayed are kept.
        await api<PublicForm>(`/v1/public-forms/${encodeURIComponent(id)}`).then(setForm, () => {});
      }
      setError({ field, text: errorMessage(err) });
      if (field) document.getElementById(`f-${field}`)?.focus();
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
        <h1 className="text-xl font-semibold break-words">{form.name}</h1>
        <p className="text-sm text-muted-foreground">{form.businessName}</p>
      </header>
      {form.fields.map((f) => <Answer key={f.target} field={f} error={error?.field === f.target ? error.text : null} />)}
      {/* Hidden from people and screen readers; bots fill it in. */}
      <div aria-hidden className="absolute -left-[9999px]"><label>Homepage<input name="homepage" tabIndex={-1} autoComplete="off" maxLength={500} /></label></div>
      {error && !known && <p role="alert" className="text-sm text-destructive">{error.text}</p>}
      <Button type="submit" disabled={busy} className="w-full sm:w-fit">{busy ? 'Sending…' : form.buttonLabel}</Button>
    </form>
  );
}

const AUTOFILL: Record<string, string> = { name: 'name', email: 'email', phone: 'tel', company: 'organization', websiteUrl: 'url' };

function Answer({ field: f, error }: { field: PublicFormField; error: string | null }) {
  const id = `f-${f.target}`;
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
