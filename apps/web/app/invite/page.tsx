'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { acceptAsNewUserInput, type InvitationPreview, type Me } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { noteSignedIn } from '@/lib/signed-in';
import { api, ApiFailure } from '@/lib/api';
import { pendingInvite } from '@/lib/pending-invite';
import { useBrand } from '../brand-provider';
import { AuthForm, AuthShell } from '../auth-form';

/**
 * /invite#<token>. The token is in the fragment, which browsers never send to
 * a server, and is posted to the API in a request body. The page moves it to
 * sessionStorage and removes it from the address bar and history at once.
 */
export default function InvitePage() {
  const [token, setToken] = useState<string | null>(null);
  const brand = useBrand();
  const [preview, setPreview] = useState<InvitationPreview | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Which invitation link the page is on. Answers for an earlier link (a slow
  // preview or accept) are ignored once another link has been opened.
  const selection = useRef(0);

  useEffect(() => {
    function load() {
      const fromLink = window.location.hash.slice(1);
      // A new link replaces any token kept from an earlier one. If storage is
      // blocked, the token stays in the address bar so a reload still works.
      if (fromLink && pendingInvite.save(fromLink)) window.history.replaceState(null, '', '/invite');
      const t = fromLink || pendingInvite.peek();
      const id = ++selection.current;
      setPreview(null);
      setError(null);
      setBusy(false);
      if (!t) return setError('This invitation link is incomplete. Copy the whole link and try again.');
      setToken(t);
      api<InvitationPreview>('/v1/invitations/preview', { method: 'POST', body: { token: t } })
        .then((p) => { if (id === selection.current) setPreview(p); })
        .catch((err) => { if (id === selection.current) setError(err instanceof ApiFailure ? err.message : 'Could not reach the server'); });
    }
    load();
    api<Me>('/v1/auth/me').then(setMe).catch(() => setMe(null));
    // Another invitation link pasted into this tab: show that one instead.
    window.addEventListener('hashchange', load);
    return () => window.removeEventListener('hashchange', load);
  }, []);

  async function accept() {
    const id = selection.current;
    setBusy(true);
    setError(null);
    try {
      await api('/v1/invitations/accept', { method: 'POST', body: { token } });
      // Another link was opened meanwhile: keep its token and stay on it.
      if (id !== selection.current) return;
      pendingInvite.clear();
      noteSignedIn(true);
      window.location.assign('/');
    } catch (err) {
      if (id !== selection.current) return;
      setError(err instanceof ApiFailure ? err.message : 'Could not reach the server');
      setBusy(false);
    }
  }

  if (error && !preview) {
    return (
      <AuthShell title="Invitation unavailable">
        <Alert variant="destructive" className="mt-6"><AlertTitle>{error}</AlertTitle></Alert>
        <Link href="/sign-in" className="mt-6 text-sm underline underline-offset-4">Go to sign-in</Link>
      </AuthShell>
    );
  }
  if (!preview) return <main className="p-8 text-muted-foreground">Loading…</main>;

  const intro = (
    <>
      {preview.inviterName ?? 'Someone'} invited <strong className="text-foreground">{preview.email}</strong> to join as{' '}
      <span className="capitalize">{preview.role}</span>.
    </>
  );
  // Sign-in reads the token from sessionStorage and accepts it in the same step.
  const returnHere = '/sign-in?invite=1';

  if (me) {
    const sameEmail = me.user.email.toLowerCase() === preview.email.toLowerCase();
    return (
      <AuthShell eyebrow="Invitation" title={`Join ${preview.workspaceName}`} intro={intro}>
        {sameEmail ? (
          <Button size="lg" className="mt-8 w-full" disabled={busy} onClick={() => void accept()}>{busy ? 'Joining…' : `Join ${preview.workspaceName}`}</Button>
        ) : (
          <Alert className="mt-8">
            <AlertTitle>You are signed in as {me.user.email}</AlertTitle>
            <AlertDescription>This invitation is for {preview.email}. Sign out, then open the link again and sign in with that email.</AlertDescription>
          </Alert>
        )}
        {error && <p role="alert" className="mt-4 text-sm text-destructive">{error}</p>}
      </AuthShell>
    );
  }

  if (preview.accountExists) {
    return (
      <AuthShell eyebrow="Invitation" title={`Join ${preview.workspaceName}`} intro={intro}>
        <p className="mt-6 text-sm">You already have a {brand.name} account. Sign in to accept.</p>
        <Button asChild size="lg" className="mt-4 w-full"><Link href={returnHere}>Sign in to accept</Link></Button>
      </AuthShell>
    );
  }

  return (
    <AuthShell eyebrow="Invitation" title={`Join ${preview.workspaceName}`} intro={intro}>
      <AuthForm
        schema={acceptAsNewUserInput}
        submitLabel="Create account and join"
        fields={[
          { name: 'token', label: 'Invitation', type: 'hidden', defaultValue: token ?? '', readOnly: true },
          { name: 'email', label: 'Email', defaultValue: preview.email, readOnly: true },
          { name: 'name', label: 'Your name', autoComplete: 'name' },
          { name: 'password', label: 'Password', type: 'password', autoComplete: 'new-password' },
        ]}
        submit={async (body) => {
          await api('/v1/invitations/accept-new', { method: 'POST', body });
          pendingInvite.clear();
          noteSignedIn(true);
          window.location.assign('/');
        }}
        footer={{ text: 'Already have an account?', href: returnHere, link: 'Sign in' }}
      />
    </AuthShell>
  );
}
