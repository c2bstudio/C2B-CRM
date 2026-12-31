'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { ArrowLeft } from 'lucide-react';
import { signContractInput, type PortalContractView, type PortalHome } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { Textarea } from '@c2b/ui/textarea';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage, useUnloadWarning } from '@/lib/save';
import { ContractPageView } from '../../../../contract-view';

/** A contract for the client to read, then sign or decline. */
export default function PortalContractPage() {
  const { ws, id } = useParams<{ ws: string; id: string }>();
  return <PortalContract key={id} ws={ws.toLowerCase()} back={`/portal/${ws}`} id={id} />;
}

function PortalContract({ ws, back, id }: { ws: string; back: string; id: string }) {
  const router = useRouter();
  const [view, setView] = useState<PortalContractView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [declining, setDeclining] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useUnloadWarning(dirty && !busy);
  useEffect(() => {
    let live = true;
    void (async () => {
      const home = await api<PortalHome>('/v1/portal');
      // Signed in to another business: that page asks for this one's sign-in.
      if (home.workspaceId !== ws) { if (live) router.replace(back); return; }
      const next = await api<PortalContractView>(`/v1/portal/contracts/${encodeURIComponent(id)}`);
      if (live) { setView(next); setError(null); if (next.contract.status !== 'sent') { setFailed(null); setDirty(false); } document.title = `${next.contract.number} ${next.contract.title}`; }
    })().catch((err: unknown) => {
      if (!live) return;
      if (err instanceof ApiFailure && err.status === 401) router.replace(back); else { setView(null); setError(errorMessage(err)); }
    }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [ws, id, back, router, attempt]);

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!view) return;
    const f = new FormData(e.currentTarget);
    const parsed = signContractInput.safeParse(declining
      ? { version: view.version, sign: false, reason: String(f.get('reason') ?? '').trim() || null }
      : { version: view.version, sign: true, name: f.get('name'), ...(f.get('agreed') && { agreed: true }) });
    if (!parsed.success) return setFailed(parsed.error.issues[0]!.message);
    setBusy(true);
    setFailed(null);
    api(`/v1/portal/contracts/${encodeURIComponent(id)}/sign`, { method: 'POST', body: parsed.data }).catch((err: unknown) => {
      // A changed text needs reading again: the tick and the name start empty.
      setFailed(errorMessage(err));
    }).finally(() => setAttempt((n) => n + 1));
  }

  const k = view?.contract;
  return (
    <ContractPageView contract={k ?? null} error={error} bar={<Link href={back} className="inline-flex items-center gap-1 hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Your page</Link>}>
      <section aria-label="Your answer" className="mx-auto mt-6 grid max-w-[210mm] gap-3 px-4 print:hidden">
        {k?.status === 'signed' && <p role="status" className="font-medium">You signed this contract. You can print it or save it as a PDF from here at any time.</p>}
        {k?.status === 'declined' && <p role="status" className="font-medium">You declined this contract.</p>}
        {failed && <p role="alert" className="text-sm text-destructive">{failed}</p>}
        {k?.status === 'sent' && (
          <form key={`${view!.version}/${declining}`} method="post" onSubmit={submit} onChange={() => setDirty(true)} noValidate className="rounded-lg border bg-card p-4 sm:p-6">
            <fieldset disabled={busy} className="grid gap-4">
              <h2 className="text-lg font-semibold">{declining ? 'Decline this contract' : 'Sign this contract'}</h2>
              {declining
                ? <Field label="What is not right? (optional)" htmlFor="c-reason"><Textarea id="c-reason" name="reason" rows={3} maxLength={2000} /></Field>
                : (
                  <>
                    <Field label="Your full name" htmlFor="c-name" hint="Typing your name here is your signature."><Input id="c-name" name="name" autoComplete="name" maxLength={200} required className="max-w-sm" /></Field>
                    <label className="flex items-start gap-2 text-sm"><input type="checkbox" name="agreed" value="yes" className="mt-0.5 size-4 accent-[var(--brand)]" /> I have read this contract and agree to it, and I may sign for {k.parties?.buyer.name}.</label>
                    <p className="text-sm text-muted-foreground">We keep your name, email address, IP address, browser and the time with the contract, as a record of your signature.</p>
                  </>
                )}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" variant={declining ? 'destructive' : 'default'}>{busy ? 'Sending…' : declining ? 'Decline' : 'Sign'}</Button>
                <Button type="button" variant="outline" onClick={() => { setDeclining(!declining); setFailed(null); }}>{declining ? 'Go back' : 'Decline instead'}</Button>
              </div>
            </fieldset>
          </form>
        )}
      </section>
    </ContractPageView>
  );
}
