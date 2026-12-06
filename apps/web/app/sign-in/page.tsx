'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { mfaCodeInput, signInInput, type SignInResult } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { api } from '@/lib/api';
import { AuthForm, AuthShell } from '../auth-form';

/** Only same-site paths, so a crafted link cannot send people elsewhere after sign-in. */
const safeNext = (value: string | null) => (value && /^\/(?!\/)[\w\-/#.]*$/.test(value) ? value : '/');

function SignIn() {
  const router = useRouter();
  const next = safeNext(useSearchParams().get('next'));
  const [challenge, setChallenge] = useState<string | null>(null);
  const done = () => (next.startsWith('/invite') ? window.location.assign(next) : router.replace(next));

  if (challenge) {
    return (
      <AuthShell title="Enter your code" intro="Open your authenticator app and enter the 6-digit code. Lost your phone? Use a recovery code.">
        <AuthForm
          schema={mfaCodeInput}
          submitLabel="Verify"
          fields={[{ name: 'code', label: 'Code', autoComplete: 'one-time-code' }]}
          submit={async ({ code }) => {
            await api('/v1/auth/2fa/verify', { method: 'POST', body: { challenge, code } });
            done();
          }}
        />
        <Button variant="link" className="mt-4 self-start px-0" onClick={() => setChallenge(null)}>Back to password</Button>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Sign in">
      <AuthForm
        schema={signInInput}
        submitLabel="Sign in"
        fields={[
          { name: 'email', label: 'Email', type: 'email', autoComplete: 'email' },
          { name: 'password', label: 'Password', type: 'password', autoComplete: 'current-password' },
        ]}
        submit={async (body) => {
          const res = await api<SignInResult>('/v1/auth/sign-in', { method: 'POST', body });
          if ('mfaRequired' in res) setChallenge(res.challenge);
          else done();
        }}
        footer={{ text: 'New to C2B CRM?', href: '/sign-up', link: 'Create an account' }}
      />
    </AuthShell>
  );
}

export default function SignInPage() {
  return <Suspense><SignIn /></Suspense>;
}
