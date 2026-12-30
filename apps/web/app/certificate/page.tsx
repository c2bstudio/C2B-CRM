'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ArrowLeft, Printer } from 'lucide-react';
import type { Me, PartnerHome } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { api, ApiFailure } from '@/lib/api';
import { TIER_NAME } from '@/lib/partner';
import { errorMessage } from '@/lib/save';

/** The partner's certificate, to print or save as a PDF. */
export default function CertificatePage() {
  const router = useRouter();
  const [state, setState] = useState<{ partner: NonNullable<PartnerHome['me']> | null; business: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    Promise.all([api<PartnerHome>('/v1/partner'), api<Me>('/v1/auth/me')]).then(([home, me]) => { if (live) setState({ partner: home.me, business: me.workspace.name }); }, (err) => {
      if (!live) return;
      if (err instanceof ApiFailure && err.status === 401) router.replace('/sign-in?next=/certificate');
      else setError(errorMessage(err));
    });
    return () => { live = false; };
  }, [router]);
  const p = state?.partner;
  return (
    <main className="mx-auto grid min-h-dvh max-w-4xl content-start gap-4 p-4 print:max-w-none print:p-0">
      <style>{'@page { size: A4 landscape; margin: 12mm; }'}</style>
      <nav className="flex items-center justify-between gap-3 text-sm text-muted-foreground print:hidden">
        <Link href="/partner" className="inline-flex items-center gap-1 hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Partner programme</Link>
        {p?.certifiedAt && <Button size="sm" onClick={() => window.print()}><Printer /> Print or save as PDF</Button>}
      </nav>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!state && !error && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
      {state && !p?.certifiedAt && <p className="text-sm">There is no certificate yet. <Link href="/partner" className="underline underline-offset-4">Take the course</Link> first.</p>}
      {p?.certifiedAt && (
        <article className="grid content-center gap-6 rounded-lg border-4 border-double bg-white px-6 py-16 text-center text-stone-900 print:min-h-[170mm]">
          <p className="text-sm font-semibold tracking-[0.2em] uppercase">C2B CRM</p>
          <h1 className="text-3xl font-semibold">Certified partner</h1>
          <p>This certifies that</p>
          <p className="text-2xl font-semibold break-words">{p.certifiedName}</p>
          <p className="break-words">of {state!.business} passed the partner course on {new Date(p.certifiedAt).toLocaleDateString(undefined, { dateStyle: 'long' })}.</p>
          <p className="text-sm text-stone-600">Partner code {p.code} · {TIER_NAME[p.tier]} partner</p>
        </article>
      )}
    </main>
  );
}
