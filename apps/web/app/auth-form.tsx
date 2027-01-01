'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import type { Validator } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { useBrand } from './brand-provider';
import { BOT_CHECK, BotCheck } from './bot-check';
import { ApiFailure } from '@/lib/api';

export interface AuthField {
  name: string; label: string; type?: string; autoComplete?: string;
  inputMode?: 'numeric' | 'text'; defaultValue?: string; readOnly?: boolean;
}

/** The narrow centred page used by sign-in, sign-up and invitations. */
export function AuthShell({ eyebrow, title, intro, children }: {
  eyebrow?: string; title: string; intro?: React.ReactNode; children: React.ReactNode;
}) {
  const brand = useBrand();
  return (
    <main className="grid min-h-dvh place-items-center bg-muted p-4">
      <Card className="w-full max-w-sm gap-0 p-5 sm:p-6">
        {brand.logo && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={brand.logo} alt={brand.name} className="mb-6 max-h-12 max-w-48 self-start object-contain" />
        )}
        {(eyebrow || !brand.logo) && <p className="text-sm font-bold [overflow-wrap:anywhere]">{eyebrow ?? brand.name}</p>}
        <h1 className="mt-2 text-2xl font-semibold [overflow-wrap:anywhere]">{title}</h1>
        {intro && <div className="mt-2 text-sm text-muted-foreground">{intro}</div>}
        {children}
      </Card>
    </main>
  );
}

/** A form validated with the same Zod schema as the API, then handed to `submit`. */
export function AuthForm<T>({ schema, fields, submitLabel, submit, footer, botCheck }: {
  schema: Validator<T>;
  fields: AuthField[];
  submitLabel: string;
  submit: (data: T) => Promise<void>;
  footer?: { text: string; href: string; link: string };
  /** Ask Cloudflare whether this is a person, where that is set up. */
  botCheck?: boolean;
}) {
  const [turnstile, setTurnstile] = useState('');
  const [checkFailed, setCheckFailed] = useState(false);
  const [round, setRound] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // These pages are served as static HTML. Until the script runs, submitting
  // would be the browser's own, sending the password to this page: the button
  // stays disabled (which also stops Enter) and the form says POST, so a
  // password never lands in an address, the history or a server log.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const parsed = schema.safeParse({ ...Object.fromEntries(new FormData(e.currentTarget)), ...(turnstile && { turnstile }) });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the form');
    if (botCheck && BOT_CHECK && !turnstile && !checkFailed) return setError('Wait for the check that you are a person, then try again.');
    setBusy(true);
    try {
      await submit(parsed.data);
    } catch (err) {
      setError(err instanceof ApiFailure ? err.message : 'Could not reach the server');
      setBusy(false);
      setRound((n) => n + 1); // a check counts once
    }
  }

  return (
    <>
      <form method="post" onSubmit={onSubmit} className="mt-8 grid gap-4" noValidate>
        {fields.map((f, i) => f.type === 'hidden' ? (
          <input key={f.name} type="hidden" name={f.name} value={f.defaultValue ?? ''} />
        ) : (
          <Field key={f.name} label={f.label} htmlFor={f.name}>
            <Input id={f.name} name={f.name} type={f.type ?? 'text'} autoComplete={f.autoComplete} inputMode={f.inputMode}
              defaultValue={f.defaultValue} readOnly={f.readOnly} autoFocus={i === 0 && !f.readOnly} required />
          </Field>
        ))}
        {botCheck && <BotCheck key={round} onToken={setTurnstile} onFailed={setCheckFailed} />}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <Button type="submit" size="lg" disabled={!ready || busy} className="w-full">{busy ? 'Please wait…' : submitLabel}</Button>
      </form>
      {footer && (
        <p className="mt-6 text-sm text-muted-foreground">
          {footer.text}{' '}
          <Link href={footer.href} className="font-medium text-foreground underline underline-offset-4">{footer.link}</Link>
        </p>
      )}
    </>
  );
}
