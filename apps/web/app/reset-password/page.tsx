'use client';

import { useEffect, useState } from 'react';
import { resetPasswordInput } from '@c2b/schemas';
import { api } from '@/lib/api';
import { AuthForm, AuthShell } from '../auth-form';

/** /reset-password#<token>. The token stays in the fragment, which browsers never send to a server. */
export default function ResetPasswordPage() {
  const [token, setToken] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  useEffect(() => {
    const load = () => { setToken(window.location.hash.slice(1)); setDone(false); };
    load();
    window.addEventListener('hashchange', load);
    return () => window.removeEventListener('hashchange', load);
  }, []);

  if (token === null) return <main className="p-8 text-muted-foreground">Loading…</main>;
  if (done) {
    return (
      <AuthShell title="Password changed" intro={<p role="status">You were signed out everywhere. Sign in with the new password.</p>}>
        <a href="/sign-in" className="mt-6 text-sm font-medium underline underline-offset-4">Sign in</a>
      </AuthShell>
    );
  }
  return (
    <AuthShell title="Choose a new password">
      <AuthForm
        key={token}
        schema={resetPasswordInput}
        submitLabel="Save password"
        fields={[
          { name: 'token', label: 'Link', type: 'hidden', defaultValue: token },
          { name: 'password', label: 'New password (10 characters or more)', type: 'password', autoComplete: 'new-password' },
        ]}
        submit={async (body) => {
          await api('/v1/auth/reset-password', { method: 'POST', body });
          // Another link may have been opened meanwhile: that one is not used yet.
          if (window.location.hash.slice(1) === token) setDone(true);
        }}
        footer={{ text: 'Link too old?', href: '/forgot-password', link: 'Get a new one' }}
      />
    </AuthShell>
  );
}
