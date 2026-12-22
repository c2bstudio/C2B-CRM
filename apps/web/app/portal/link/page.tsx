'use client';

import { useEffect, useRef, useState } from 'react';
import { portalPasswordInput, type PortalEntry, type PortalLinkPreview } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { AuthForm, AuthShell } from '../../auth-form';

/** /portal/link#<token>: a client chooses a password. The token stays in the fragment, which browsers never send to a server. */
export default function PortalLinkPage() {
  const [link, setLink] = useState<{ token: string; preview: PortalLinkPreview } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  useEffect(() => {
    function load() {
      const mine = ++latest.current;
      const token = window.location.hash.slice(1);
      setLink(null);
      setError(null);
      api<PortalLinkPreview>('/v1/portal/link/open', { method: 'POST', body: { token } }).then(
        (preview) => { if (mine === latest.current) setLink({ token, preview }); }, (err) => { if (mine === latest.current) setError(errorMessage(err)); });
    }
    load();
    window.addEventListener('hashchange', load);
    return () => { latest.current++; window.removeEventListener('hashchange', load); };
  }, []);

  if (error) return <AuthShell eyebrow="Client portal" title="Link unavailable"><Alert variant="destructive" className="mt-6"><AlertTitle>{error}</AlertTitle></Alert></AuthShell>;
  if (!link) return <main className="p-8 text-muted-foreground">Loading…</main>;
  return (
    <AuthShell eyebrow={link.preview.business} title="Choose a password" intro={<>You will sign in with <strong className="text-foreground">{link.preview.email}</strong>.</>}>
      <AuthForm
        key={link.token}
        schema={portalPasswordInput}
        submitLabel="Save and sign in"
        fields={[
          { name: 'token', label: 'Link', type: 'hidden', defaultValue: link.token },
          { name: 'password', label: 'Password (10 characters or more)', type: 'password', autoComplete: 'new-password' },
        ]}
        submit={async (data) => {
          const { workspaceId } = await api<PortalEntry>('/v1/portal/link/use', { method: 'POST', body: data });
          window.location.replace(`/portal/${workspaceId}`);
        }}
      />
    </AuthShell>
  );
}
