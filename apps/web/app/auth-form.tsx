'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import type { Validator } from '@c2b/schemas';
import { api, ApiFailure } from '@/lib/api';

interface Field { name: string; label: string; type?: string; autoComplete?: string }

interface Props {
  title: string;
  submitLabel: string;
  endpoint: string;
  schema: Validator<unknown>;
  fields: Field[];
  footer: { text: string; href: string; link: string };
}

/** Shared sign-in and sign-up form, validated with the same Zod schema as the API. */
export function AuthForm({ title, submitLabel, endpoint, schema, fields, footer }: Props) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const parsed = schema.safeParse(Object.fromEntries(new FormData(e.currentTarget)));
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check the form');
      return;
    }
    setBusy(true);
    try {
      await api(endpoint, { method: 'POST', body: parsed.data });
      router.replace('/');
    } catch (err) {
      setError(err instanceof ApiFailure ? err.message : 'Could not reach the server');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center px-6">
      <p className="text-xs font-semibold uppercase tracking-[0.2em] text-accent-strong">C2B CRM</p>
      <h1 className="mt-2 text-2xl font-semibold">{title}</h1>
      <form onSubmit={onSubmit} className="mt-8 space-y-4" noValidate>
        {fields.map((f) => (
          <label key={f.name} className="block">
            <span className="text-sm text-ink-2">{f.label}</span>
            <input
              name={f.name}
              type={f.type ?? 'text'}
              autoComplete={f.autoComplete}
              required
              className="mt-1 w-full rounded-md border border-hair bg-white px-3 py-2 outline-none focus:border-ink"
            />
          </label>
        ))}
        {error && <p role="alert" className="text-sm text-accent-strong">{error}</p>}
        <button
          type="submit"
          disabled={busy}
          className="w-full rounded-md bg-ink px-4 py-2.5 font-medium text-white disabled:opacity-60"
        >
          {busy ? 'Please wait…' : submitLabel}
        </button>
      </form>
      <p className="mt-6 text-sm text-ink-2">
        {footer.text}{' '}
        <Link href={footer.href} className="font-medium text-ink underline underline-offset-4">{footer.link}</Link>
      </p>
    </main>
  );
}
