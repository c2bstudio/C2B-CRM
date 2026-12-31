'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { mfaCodeInput, signInInput, type SessionIssued, type SignInResult } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { api } from '@/lib/api';
import { useFeatures } from '@/lib/features';
import { pendingInvite } from '@/lib/pending-invite';
import { noteSignedIn } from '@/lib/signed-in';
import { useBrand } from '../brand-provider';
import { AuthForm, AuthShell } from '../auth-form';
import { SendCode } from '../whatsapp-codes';

/** Only same-site paths, so a crafted link cannot send people elsewhere after sign-in. */
const safeNext = (value: string | null) => (value && /^\/(?!\/)[\w\-/.]*(?:\?workspace=[\w-]+)?$/.test(value) ? value : '/');

function SignIn() {
  const router = useRouter();
  const brand = useBrand();
  const email = useFeatures()?.email;
  const params = useSearchParams();
  const next = safeNext(params.get('next'));
  // Coming from an invitation: accept it as part of signing in. This is also
  // how someone with no workspace left gets back in.
  const invite = params.get('invite') ? pendingInvite.peek() ?? undefined : undefined;
  const [step, setStep] = useState<Extract<SignInResult, { mfaRequired: true }> | null>(null);
  const [sending, setSending] = useState(false);
  const done = (res: SessionIssued) => {
    noteSignedIn(true);
    if (!res.invite) return router.replace(next);
    // Signed in as a different email, or the invitation could not be used:
    // the invite page (which still has the token) explains what happened.
    if (res.invite === 'email_mismatch' || res.invite === 'invalid') return window.location.assign('/invite');
    pendingInvite.clear();
    window.location.assign('/');
  };

  if (step) {
    const { challenge, whatsapp } = step;
    return (
      <AuthShell title="Enter your code" intro={!whatsapp
        ? 'Open your authenticator app and enter the 6-digit code. Lost your phone? Use a recovery code.'
        : whatsapp.sent
          ? `We sent a 6-digit code on WhatsApp to the number ending in ${whatsapp.to}. Lost your phone? Use a recovery code.`
          : `We could not send a code on WhatsApp to the number ending in ${whatsapp.to}. Ask for another, or use a recovery code.`}>
        <AuthForm
          key="code"
          schema={mfaCodeInput}
          submitLabel="Verify"
          fields={[{ name: 'code', label: 'Code', autoComplete: 'one-time-code' }]}
          submit={async ({ code }) => {
            done(await api<SessionIssued>('/v1/auth/2fa/verify', { method: 'POST', body: { challenge, code } }));
          }}
        />
        {whatsapp && <div className="mt-4"><SendCode label="Send another code" onBusy={setSending} ask={() => api('/v1/auth/2fa/resend', { method: 'POST', body: { challenge } })} /></div>}
        <Button variant="link" disabled={sending} className="mt-4 self-start px-0" onClick={() => setStep(null)}>Back to password</Button>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Sign in" intro={invite ? 'Sign in to accept your invitation.' : undefined}>
      <AuthForm
        key="password"
        schema={signInInput}
        submitLabel="Sign in"
        fields={[
          { name: 'email', label: 'Email', type: 'email', autoComplete: 'email' },
          { name: 'password', label: 'Password', type: 'password', autoComplete: 'current-password' },
        ]}
        submit={async (body) => {
          const res = await api<SignInResult>('/v1/auth/sign-in', { method: 'POST', body: { ...body, invite } });
          if ('mfaRequired' in res) setStep(res);
          else done(res);
        }}
        footer={brand.custom ? undefined : { text: `New to ${brand.name}?`, href: '/sign-up', link: 'Create an account' }}
      />
      {email && <Link href="/forgot-password" className="mt-2 text-sm text-muted-foreground underline underline-offset-4">Forgot your password?</Link>}
    </AuthShell>
  );
}

export default function SignInPage() {
  return <Suspense><SignIn /></Suspense>;
}
