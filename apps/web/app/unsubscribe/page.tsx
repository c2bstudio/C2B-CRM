'use client';

import { useEffect, useState } from 'react';
import { Button } from '@c2b/ui/button';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { AuthShell } from '../auth-form';

/** /unsubscribe#<token>, from the foot of an email. A press is asked for, so a mail scanner that opens links stops nothing. */
export default function UnsubscribePage() {
  const [token, setToken] = useState<string | null>(null);
  const [business, setBusiness] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const load = () => { setToken(window.location.hash.slice(1)); setBusiness(null); setError(null); };
    load();
    window.addEventListener('hashchange', load);
    return () => window.removeEventListener('hashchange', load);
  }, []);

  async function stop() {
    // Another link may be opened meanwhile: this answer is not about that one.
    const mine = () => window.location.hash.slice(1) === token;
    setBusy(true);
    setError(null);
    try {
      const { business } = await api<{ business: string }>('/v1/email/unsubscribe', { method: 'POST', body: { token } });
      if (mine()) setBusiness(business);
    } catch (err) {
      if (mine()) setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (business) return <AuthShell eyebrow={business} title="Done" intro={<p role="status">You will get no more of these emails from {business}. Invoices and meetings you ask for still arrive.</p>}>{null}</AuthShell>;
  return (
    <AuthShell eyebrow="Email" title="Stop these emails?" intro="Invoices and meetings you ask for still arrive.">
      {token === '' && <p role="alert" className="mt-6 text-sm text-destructive">This link is not complete. Open it from the email again.</p>}
      {error && <p role="alert" className="mt-6 text-sm text-destructive">{error}</p>}
      <Button size="lg" className="mt-6" disabled={busy || !token} onClick={() => void stop()}>{busy ? 'Please wait…' : 'Stop these emails'}</Button>
    </AuthShell>
  );
}
