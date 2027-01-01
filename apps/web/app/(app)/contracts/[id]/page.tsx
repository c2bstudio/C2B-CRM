'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Printer, RotateCcw, Send, Trash2 } from 'lucide-react';
import { contractGaps, MAX_CONTRACT, sendContractInput, updateContractInput, type Contract, type SendContractInput, type SentContract, type UpdateContractInput } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { Textarea } from '@c2b/ui/textarea';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage, SavedNote, useSave, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { ContactPicker } from '../../contacts/contact-picker';
import { ContractView } from '../../../contract-view';
import { StatusBadge } from '../status';
import { LoadingRecord } from '../../loading-parts';

export default function ContractPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useSession();
  return <ContractDetail key={`${me.workspace.id}/${id}`} id={id} />;
}

function ContractDetail({ id }: { id: string }) {
  const { me } = useSession();
  const router = useRouter();
  const canWrite = me.role !== 'viewer';
  const [contract, setContract] = useState<Contract | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  /** Kept here, so saving the draft does not put the old name back. */
  const [signer, setSigner] = useState(me.user.name);
  /** One write at a time, so the last answer shown is what is stored. */
  const [busy, setBusy] = useState(false);
  const here = useRef(true);
  useUnloadWarning(dirty);
  useEffect(() => {
    here.current = true; // again after React's dev-mode remount
    return () => { here.current = false; };
  }, []);
  useEffect(() => {
    let live = true;
    api<Contract>(`/v1/contracts/${id}`).then(
      (k) => { if (live) setContract(k); },
      (err) => {
        if (!live) return;
        if (err instanceof ApiFailure && err.status === 404) setMissing(true); else setError(errorMessage(err));
      },
    );
    return () => { live = false; };
  }, [id]);

  const stored = (k: Contract) => { if (here.current) { setContract(k); setDirty(false); } };
  /** Runs one write; the page keeps what it shows when it fails. */
  async function act<T>(work: () => Promise<T>): Promise<T> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try { return await work(); } finally { if (here.current) setBusy(false); }
  }
  const save = async (body: UpdateContractInput) => stored(await act(() => api<Contract>(`/v1/contracts/${id}`, { method: 'PATCH', body })));
  async function send(body: SendContractInput) {
    const sent = await act(() => api<SentContract>(`/v1/contracts/${id}/send`, { method: 'POST', body }));
    if (!here.current) return;
    stored(sent.contract);
    setNotice(sent.emailed ? 'Sent. We emailed your client a link to read and sign it.'
      : sent.portal ? 'Sent. It now waits in your client’s portal; tell them to sign in and read it.'
        : 'Sent, but your client has no portal login yet. Invite them from their contact page so they can sign.');
  }
  async function reopen() {
    if (!contract || (contract.status === 'sent' && !confirm('Take this contract back? Your client will not see it until you send it again.'))) return;
    try { stored(await act(() => api<Contract>(`/v1/contracts/${id}/reopen`, { method: 'POST', body: { expectedRevision: contract.revision } }))); } catch (err) { if (here.current) setError(errorMessage(err)); }
  }
  async function remove() {
    if (!contract || !confirm(`Delete ${contract.number}? You can't undo this from here.`)) return;
    try {
      await act(() => api(`/v1/contracts/${id}?expectedRevision=${contract.revision}`, { method: 'DELETE' }));
      if (here.current) router.push('/contracts');
    } catch (err) { if (here.current) setError(errorMessage(err)); }
  }

  const back = <Link href="/contracts" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Contracts</Link>;
  if (missing) {
    return <div className="grid gap-4">{back}<Card><CardHeader><CardTitle>Contract not found</CardTitle><CardDescription>It may have been deleted, or it belongs to another workspace.</CardDescription></CardHeader></Card></div>;
  }
  if (!contract) {
    return <div className="grid gap-4">{back}{error ? <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert> : <LoadingRecord />}</div>;
  }

  const k = contract;
  const row = (label: string, value: string | null | undefined) => value && <div className="grid gap-0.5"><dt className="text-muted-foreground">{label}</dt><dd className="break-words">{value}</dd></div>;
  const time = (iso: string | null | undefined) => iso && new Date(iso).toLocaleString();
  return (
    <div className="grid grid-cols-1 gap-6">
      {back}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm text-muted-foreground">{k.number}</p>
          <h1 className="text-2xl font-semibold break-words">{k.title}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
            <StatusBadge status={k.status} />
            {k.contactId && <Link href={`/contacts/${k.contactId}`} className="text-muted-foreground hover:underline">for {k.contactName}</Link>}
            {k.quoteId && <Link href={`/proposals/${k.quoteId}`} className="text-muted-foreground hover:underline">from a proposal</Link>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline"><Link href={`/print/contracts/${k.id}`}><Printer /> {k.status === 'draft' ? 'Preview' : 'Print'}</Link></Button>
          {canWrite && (k.status === 'sent' || k.status === 'declined') && <Button variant="outline" disabled={busy} onClick={() => void reopen()}><RotateCcw /> Back to draft</Button>}
        </div>
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}
      {notice && <p role="status" className="rounded-md border bg-card p-3 text-sm">{notice}</p>}
      {k.status === 'declined' && <p className="rounded-md border bg-card p-3 text-sm whitespace-pre-line break-words">{k.declineReason ? `Your client declined and wrote: ${k.declineReason}` : 'Your client declined and gave no reason.'}</p>}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
        {canWrite && k.status === 'draft'
          ? <Editor key={`editor-${k.revision}`} contract={k} disabled={busy} save={save} onDirty={() => setDirty(true)} />
          : <Card className="overflow-hidden py-0"><ContractView contract={k} /></Card>}
        <div className="grid content-start gap-6">
          {canWrite && k.status === 'draft' && <SendCard key={`send-${k.revision}`} contract={k} signer={signer} onSigner={setSigner} disabled={busy || dirty} dirty={dirty} send={send} />}
          <Card>
            <CardHeader><CardTitle className="text-base">Record</CardTitle></CardHeader>
            <CardContent>
              <dl className="grid gap-3 text-sm">
                {row('Created', time(k.createdAt))}
                {row('Sent', time(k.sentAt))}
                {row('Declined', time(k.declinedAt))}
                {row('Signed', time(k.signed?.at))}
                {row('Signed by', k.signed && `${k.signed.name}, signed in as ${k.signed.email}`)}
                {row('IP address', k.signedFrom?.ip)}
                {row('Browser', k.signedFrom?.browser)}
              </dl>
            </CardContent>
          </Card>
          {k.status === 'signed'
            ? <p className="text-sm text-muted-foreground">A signed contract cannot be changed or deleted. For new terms, write a new one.</p>
            : canWrite && <Button variant="outline" className="w-fit text-destructive" disabled={busy} onClick={() => void remove()}><Trash2 /> Delete contract</Button>}
        </div>
      </div>
    </div>
  );
}

/** Title, client and text while it is a draft. */
function Editor({ contract, disabled, save, onDirty }: { contract: Contract; disabled: boolean; save: (body: UpdateContractInput) => Promise<void>; onDirty: () => void }) {
  const { error, busy, done, run } = useSave(updateContractInput);
  const [title, setTitle] = useState(contract.title);
  const [contactId, setContactId] = useState(contract.contactId ?? '');
  const [body, setBody] = useState(contract.body);
  const change = <T,>(set: (v: T) => void) => (v: T) => { set(v); onDirty(); };
  function submit(e: FormEvent) {
    e.preventDefault();
    void run({ expectedRevision: contract.revision, title, contactId: contactId || null, body }, save);
  }
  return (
    <Card>
      <CardHeader><CardTitle>Contract</CardTitle><CardDescription>Start a line with # to make it a heading. Fill in every place in [square brackets].</CardDescription></CardHeader>
      <CardContent>
        <form method="post" onSubmit={submit} noValidate>
          <fieldset disabled={disabled || busy} className="grid gap-4">
            <Field label="Title" htmlFor="k-title"><Input id="k-title" value={title} maxLength={200} onChange={(e) => change(setTitle)(e.target.value)} autoComplete="off" /></Field>
            <Field label="Client" htmlFor="k-contact"><ContactPicker id="k-contact" value={contactId} onChange={change(setContactId)} disabled={disabled || busy} emptyLabel="No client yet" /></Field>
            <Field label="Text" htmlFor="k-body"><Textarea id="k-body" rows={26} maxLength={MAX_CONTRACT} value={body} onChange={(e) => change(setBody)(e.target.value)} className="leading-relaxed" /></Field>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <div className="flex flex-wrap items-center justify-end gap-2"><SavedNote show={done} /><Button type="submit">{busy ? 'Saving…' : 'Save draft'}</Button></div>
          </fieldset>
        </form>
      </CardContent>
    </Card>
  );
}

/** Your side signs by sending: the name typed here goes on the contract. */
function SendCard({ contract, signer, onSigner, disabled, dirty, send }: { contract: Contract; signer: string; onSigner: (name: string) => void; disabled: boolean; dirty: boolean; send: (body: SendContractInput) => Promise<void> }) {
  const { error, busy, run } = useSave(sendContractInput);
  const gaps = contractGaps(contract.body);
  function submit(e: FormEvent) {
    e.preventDefault();
    if (gaps.length && !confirm(`These places are still to be filled in: ${gaps.join(', ')}. Send it anyway?`)) return;
    void run({ expectedRevision: contract.revision, senderName: signer }, send);
  }
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Send to sign</CardTitle><CardDescription>Your client reads and signs it in their portal. The text is fixed once it is sent.</CardDescription></CardHeader>
      <CardContent>
        <form method="post" onSubmit={submit} noValidate>
          <fieldset disabled={disabled || busy} className="grid gap-3">
            <Field label="Who signs for you" htmlFor="k-sender" hint="Sending puts this name on the contract as your signature."><Input id="k-sender" name="senderName" value={signer} onChange={(e) => onSigner(e.target.value)} maxLength={200} autoComplete="name" /></Field>
            {!!gaps.length && <p className="text-sm break-words text-muted-foreground">Still to fill in: {gaps.join(', ')}</p>}
            {dirty && <p className="text-sm text-muted-foreground">Save your changes first.</p>}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <Button type="submit" className="w-fit"><Send /> {busy ? 'Sending…' : 'Sign and send'}</Button>
          </fieldset>
        </form>
      </CardContent>
    </Card>
  );
}
