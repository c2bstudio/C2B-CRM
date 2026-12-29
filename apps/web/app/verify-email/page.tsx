'use client';

import { useEffect, useState } from 'react';
import { verifyEmailInput } from '@c2b/schemas';
import { api } from '@/lib/api';
import { useBrand } from '../brand-provider';
import { AuthForm, AuthShell } from '../auth-form';

/** /verify-email#<token>. A button, so that a mail scanner opening the link does not confirm it. */
export default function VerifyEmailPage() {
  const [token, setToken] = useState<string | null>(null);
  const brand = useBrand();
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
      <AuthShell title="Your email is confirmed" intro={<p role="status">You can write to clients from your workspace now.</p>}>
        <a href="/" className="mt-6 text-sm font-medium underline underline-offset-4">Open {brand.name}</a>
      </AuthShell>
    );
  }
  return (
    <AuthShell title="Confirm your email" intro="One click, and your address is confirmed.">
      <AuthForm
        key={token}
        schema={verifyEmailInput}
        submitLabel="Confirm my email"
        fields={[{ name: 'token', label: 'Link', type: 'hidden', defaultValue: token }]}
        submit={async (body) => {
          await api('/v1/auth/verify-email', { method: 'POST', body });
          // Another link may have been opened meanwhile: that one is not used yet.
          if (window.location.hash.slice(1) === token) setDone(true);
        }}
        footer={{ text: 'Link too old?', href: '/', link: 'Open the app for a new one' }}
      />
    </AuthShell>
  );
}
