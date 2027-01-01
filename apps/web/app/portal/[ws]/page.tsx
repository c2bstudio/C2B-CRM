'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Check, Circle, Download, LogOut } from 'lucide-react';
import { portalCodeInput, portalSignInCodeInput, portalSignInInput, type MfaSetup, type PortalFile, type PortalSignInInput, type PortalHome, type PortalMilestone, type PortalProject } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { Textarea } from '@c2b/ui/textarea';
import { api, ApiFailure } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { errorMessage, useUnloadWarning } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';
import { fileSize, openFile } from '../../(app)/files-panel';
import { AuthForm, AuthShell } from '../../auth-form';

const PROJECT = { planning: 'Planning', active: 'In progress', on_hold: 'On hold', done: 'Done' } as const;
const QUOTE = { draft: 'Draft', sent: 'Waiting for your answer', accepted: 'Accepted', declined: 'Declined' } as const;
const CONTRACT = { sent: 'Waiting for you to sign', signed: 'Signed', declined: 'Declined' } as const;
const INVOICE = { sent: 'To pay', paid: 'Paid', void: 'Cancelled' } as const;
const day = (d: string) => new Date(d.length === 10 ? `${d}T00:00:00` : d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/** /portal/<workspace>: a client's own page, or the sign-in form for it. */
export default function PortalPage() {
  const { ws } = useParams<{ ws: string }>();
  const [home, setHome] = useState<PortalHome | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The email and password that were right, while the code is still to come. */
  const [half, setHalf] = useState<PortalSignInInput | null>(null);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const next = await api<PortalHome>('/v1/portal');
      if (mine !== latest.current) return;
      // Signed in to another business: this address asks for its own sign-in.
      const here = next.workspaceId === ws.toLowerCase();
      setHome(here ? next : null);
      setSignedOut(!here);
      setError(null);
    } catch (err) {
      if (mine !== latest.current) return;
      if (err instanceof ApiFailure && err.status === 401) { setHome(null); setSignedOut(true); } else setError(errorMessage(err));
    }
  }, [ws]);
  useEffect(() => {
    void load();
    return () => { latest.current++; };
  }, [load]);

  const enter = async (body: PortalSignInInput) => { await api('/v1/portal/sign-in', { method: 'POST', body }); setHalf(null); setSignedOut(false); await load(); };
  if (signedOut && half) {
    return (
      <AuthShell key="code" eyebrow="Client portal" title="Enter your code" intro="Open your authenticator app and type the 6-digit code it shows.">
        <AuthForm key="code" schema={portalSignInCodeInput} submitLabel="Sign in" fields={[{ name: 'code', label: 'Code', inputMode: 'numeric', autoComplete: 'one-time-code' }]} submit={({ code }) => enter({ ...half, code })} />
        <Button variant="link" className="mt-4 justify-self-start px-0" onClick={() => setHalf(null)}>Start again</Button>
        <p className="mt-4 text-sm text-muted-foreground">Lost your phone? Ask the business that invited you to turn this off.</p>
      </AuthShell>
    );
  }
  if (signedOut) {
    return (
      <AuthShell eyebrow="Client portal" title="Sign in" intro="See your projects, proposals, contracts and invoices.">
        <AuthForm schema={portalSignInInput} submitLabel="Sign in"
          fields={[
            { name: 'workspaceId', label: 'Business', type: 'hidden', defaultValue: ws },
            { name: 'email', label: 'Email', type: 'email', autoComplete: 'username' },
            { name: 'password', label: 'Password', type: 'password', autoComplete: 'current-password' },
          ]}
          submit={(data) => enter(data).catch((err: unknown) => { if (err instanceof ApiFailure && err.code === 'mfa_needed') setHalf(data); else throw err; })} />
        <p className="mt-6 text-sm text-muted-foreground">Forgot your password? Ask the business that invited you for a new link.</p>
      </AuthShell>
    );
  }
  if (!home) {
    return (
      <main className="grid justify-items-start gap-3 p-8">
        {error ? <><p role="alert" className="text-destructive">{error}</p><Button variant="outline" onClick={() => void load()}>Try again</Button></> : <p className="text-muted-foreground">Loading…</p>}
      </main>
    );
  }
  async function signOut() {
    try { await api('/v1/portal/sign-out', { method: 'POST' }); latest.current++; setHome(null); setSignedOut(true); } catch (err) { setError(errorMessage(err)); }
  }

  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 gap-6 px-4 py-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold break-words text-brand-strong">{home.business}</p>
          <h1 className="text-2xl font-semibold break-words">Hello, {home.name}</h1>
        </div>
        <Button variant="outline" size="sm" onClick={() => void signOut()}><LogOut /> Sign out</Button>
      </header>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <main className="grid grid-cols-1 gap-6">
        <Section title="Projects" empty="No projects to show yet." count={home.projects.length}>
          {home.projects.map((p) => <Project key={p.id} project={p} onAnswered={load} />)}
        </Section>
        <Section title="Proposals" empty="No proposals yet." count={home.quotes.length}>
          <Rows items={home.quotes.map((q) => ({
            id: q.id, href: `/portal/${home.workspaceId}/quotes/${q.id}`, title: q.title, status: QUOTE[q.status], strong: q.status === 'sent',
            about: [q.number, formatMoney(q.totalPaise, q.currency), q.status === 'sent' && q.validUntil && `valid until ${day(q.validUntil)}`],
          }))} />
        </Section>
        {!!home.contracts.length && (
          <Section title="Contracts" empty="" count={home.contracts.length}>
            <Rows items={home.contracts.map((k) => ({ id: k.id, href: `/portal/${home.workspaceId}/contracts/${k.id}`, title: k.title, status: CONTRACT[k.status], strong: k.status === 'sent', about: [k.number, `sent ${day(k.sentAt)}`] }))} />
          </Section>
        )}
        <Section title="Invoices" empty="No invoices yet." count={home.invoices.length}>
          <Rows items={home.invoices.map((i) => ({
            id: i.id, href: `/portal/${home.workspaceId}/invoices/${i.id}`, title: i.title, status: INVOICE[i.status], strong: i.status === 'sent',
            about: [i.number, formatMoney(i.totalPaise, i.currency), i.status === 'sent' && i.dueOn && `due ${day(i.dueOn)}`],
          }))} />
        </Section>
        <SignInSafety userId={home.userId} on={home.mfa} onChanged={load} />
      </main>
    </div>
  );
}

/** Two-factor sign-in, when the client wants it. */
function SignInSafety({ userId, on, onChanged }: { userId: string; on: boolean; onChanged: () => Promise<void> }) {
  const [setup, setSetup] = useState<MfaSetup | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function act(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try { await work(); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  function turn(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const parsed = portalCodeInput.safeParse({ ...Object.fromEntries(new FormData(e.currentTarget)), userId });
    if (!parsed.success) return setError(parsed.error.issues[0]!.message);
    void act(async () => {
      await api(`/v1/portal/2fa/${on ? 'disable' : 'enable'}`, { method: 'POST', body: parsed.data });
      setSetup(null);
      setAsking(false);
      await onChanged();
    });
  }
  const form = (
    <form method="post" onSubmit={turn} noValidate className="flex flex-wrap items-end gap-2">
      <Field label={on ? 'Current code' : 'Code'} htmlFor="p-code"><Input id="p-code" name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} className="w-32" /></Field>
      <Button type="submit" variant={on ? 'outline' : 'default'} disabled={busy}>{busy ? 'Please wait…' : on ? 'Turn off' : 'Turn on'}</Button>
      <Button type="button" variant="ghost" disabled={busy} onClick={() => { setSetup(null); setAsking(false); setError(null); }}>Cancel</Button>
    </form>
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">Two-factor sign-in <Badge variant={on ? 'success' : 'outline'}>{on ? 'On' : 'Off'}</Badge></CardTitle>
        <CardDescription>{on ? 'Signing in asks for a code from your authenticator app after your password.' : 'Also ask for a code from an authenticator app on your phone when you sign in.'}</CardDescription>
      </CardHeader>
      <CardContent className="grid justify-items-start gap-3">
        {!on && setup ? (
          <div className="grid gap-4 sm:grid-cols-[12rem_1fr]">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`data:image/svg+xml;utf8,${encodeURIComponent(setup.qrSvg)}`} alt="QR code for your authenticator app" className="size-48 rounded-lg border bg-white p-2" />
            <div className="grid min-w-0 content-start gap-3 text-sm">
              <p>Scan this with your authenticator app, then enter the code it shows.</p>
              <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">Can’t scan? Enter this key</summary><code className="mt-1 block break-all text-foreground">{setup.secret.match(/.{1,4}/g)?.join(' ')}</code></details>
              {form}
            </div>
          </div>
        ) : on && asking ? form : (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => (on ? setAsking(true) : void act(async () => { setSetup(await api<MfaSetup>('/v1/portal/2fa/setup', { method: 'POST', body: { userId } })); }))}>{on ? 'Turn off' : busy ? 'Starting…' : 'Set it up'}</Button>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </CardContent>
    </Card>
  );
}

function Section({ title, empty, count, children }: { title: string; empty: string; count: number; children: ReactNode }) {
  return <section className="grid grid-cols-1 gap-3"><h2 className="text-lg font-semibold">{title}</h2>{count ? children : <p className="text-sm text-muted-foreground">{empty}</p>}</section>;
}

function Rows({ items }: { items: { id: string; href: string; title: string; status: string; strong: boolean; about: (string | false | null)[] }[] }) {
  return (
    <ul className="divide-y rounded-lg border bg-card">
      {items.map((r) => (
        <li key={r.id}>
          <Link href={r.href} className="flex flex-wrap items-center justify-between gap-2 p-4 hover:bg-accent">
            <span className="min-w-0"><span className="block font-medium break-words">{r.title}</span><span className="text-sm text-muted-foreground">{r.about.filter(Boolean).join(' · ')}</span></span>
            <Badge variant={r.strong ? 'default' : 'secondary'}>{r.status}</Badge>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function Project({ project: p, onAnswered }: { project: PortalProject; onAnswered: () => Promise<void> }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="break-words">{p.name}</CardTitle>
        <CardDescription>{[PROJECT[p.status], `${p.progress}% done`, p.dueOn && `due ${day(p.dueOn)}`].filter(Boolean).join(' · ')}</CardDescription>
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={`${p.name} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={p.progress}>
          <div className="h-full bg-brand" style={{ width: `${p.progress}%` }} />
        </div>
      </CardHeader>
      {p.milestones.length > 0 && <CardContent><ol className="grid gap-4">{p.milestones.map((m) => <Milestone key={m.id} milestone={m} onAnswered={onAnswered} />)}</ol></CardContent>}
      {p.files.length > 0 && <CardContent><Files files={p.files} /></CardContent>}
    </Card>
  );
}

function Files({ files }: { files: PortalFile[] }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function open(id: string) {
    setBusy(true);
    setError(null);
    try { await openFile(`/v1/portal/files/${id}/link`); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  return (
    <div className="grid gap-2">
      <h3 className="text-sm font-semibold">Files</h3>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <ul className="divide-y rounded-lg border">
        {files.map((f) => (
          <li key={f.id} className="flex items-center justify-between gap-2 p-3">
            <div className="min-w-0"><p className="text-sm font-medium break-words">{f.name}</p><p className="text-xs text-muted-foreground">{fileSize(f.size)} · {day(f.createdAt)}</p></div>
            <Button variant="ghost" size="icon" disabled={busy} aria-label={`Download ${f.name}`} onClick={() => void open(f.id)}><Download /></Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Milestone({ milestone: m, onAnswered }: { milestone: PortalMilestone; onAnswered: () => Promise<void> }) {
  /** The version the feedback is about: another one closes the form, so nobody answers what they have not seen. */
  const [about, setAbout] = useState<string | null>(null);
  const asking = about === m.version;
  const [comment, setComment] = useState('');
  useUnloadWarning(about !== null && comment.trim() !== '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The same answer keeps its id, so sending it again after a lost reply does not count twice. */
  const sent = useRef<{ id: string; what: string } | null>(null);
  async function say(answer: 'approved' | 'changes') {
    const what = `${m.version}/${answer}/${comment}`;
    if (sent.current?.what !== what) sent.current = { id: uuidv7(), what };
    setBusy(true);
    setError(null);
    try {
      await api('/v1/portal/answers', { method: 'POST', body: { id: sent.current.id, kind: 'milestone', recordId: m.id, version: m.version, answer, ...(answer === 'changes' && { comment }) } });
      sent.current = null;
      setAbout(null);
      setComment('');
      await onAnswered();
    } catch (err) {
      setError(errorMessage(err));
      if (err instanceof ApiFailure && err.code === 'stale') await onAnswered();
    } finally {
      setBusy(false);
    }
  }
  return (
    <li className="flex gap-3">
      {m.doneAt ? <Check className="mt-0.5 size-5 shrink-0 text-success" aria-label="Done" /> : <Circle className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-label="Not done yet" />}
      <div className="grid min-w-0 flex-1 gap-2">
        <div>
          <p className="font-medium break-words">{m.name}</p>
          {(m.doneAt || m.dueOn) && <p className="text-sm text-muted-foreground">{m.doneAt ? `Done ${day(m.doneAt)}` : `Due ${day(m.dueOn!)}`}</p>}
          {m.answer && (
            <p className="text-sm break-words text-muted-foreground">
              {m.answer.answer === 'approved' ? 'You approved this' : 'You asked for changes'} on {day(m.answer.at)}{m.answer.comment && `: ${m.answer.comment}`}{!m.answer.current && '. It has been updated since.'}
            </p>
          )}
        </div>
        {asking ? (
          <form className="grid gap-2" onSubmit={(e) => { e.preventDefault(); void say('changes'); }}>
            <label className="text-sm font-medium" htmlFor={`c-${m.id}`}>What should change?</label>
            <Textarea id={`c-${m.id}`} value={comment} onChange={(e) => setComment(e.target.value)} maxLength={2000} required autoFocus disabled={busy} />
            <div className="flex gap-2"><Button type="submit" size="sm" disabled={busy || !comment.trim()}>{busy ? 'Sending…' : 'Send'}</Button><Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setAbout(null)}>Cancel</Button></div>
          </form>
        ) : !(m.answer?.current && m.answer.answer === 'approved') && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} aria-label={`Approve ${m.name}`} onClick={() => void say('approved')}>{busy ? 'Sending…' : 'Approve'}</Button>
            <Button size="sm" variant="outline" disabled={busy} aria-label={`Ask for changes to ${m.name}`} onClick={() => { setError(null); setAbout(m.version); }}>Ask for changes</Button>
          </div>
        )}
        {about !== null && !asking && !error && <p role="status" className="text-sm">This was updated while you were writing. Look at it again; your text is kept.</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </div>
    </li>
  );
}
