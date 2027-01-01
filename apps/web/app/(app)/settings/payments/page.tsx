'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Copy } from 'lucide-react';
import { savePaymentAccountInput, type PaymentAccount } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api, API_URL } from '@/lib/api';
import { useFeatures } from '@/lib/features';
import { errorMessage, SavedNote, useSave, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { LoadingLines } from '../../loading-parts';

/** Settings › Payments: everyone sees whether it is connected; owners and admins change it. */
export default function PaymentSettingsPage() {
  const { me } = useSession();
  return <PaymentSettings key={me.workspace.id} canManage={me.role === 'owner' || me.role === 'admin'} />;
}

function PaymentSettings({ canManage }: { canManage: boolean }) {
  const features = useFeatures();
  const [account, setAccount] = useState<PaymentAccount | null>();
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  /** Bumped by every load and by leaving; older answers are dropped. */
  const gen = useRef(0);
  const load = useCallback(async () => {
    const g = ++gen.current;
    setError(null);
    try {
      const now = (await api<{ account: PaymentAccount | null }>('/v1/payment-account')).account;
      if (g !== gen.current) return;
      setAccount(now);
      setVersion((v) => v + 1);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);
  async function disconnect() {
    if (!confirm('Disconnect Razorpay? Open payment links are cancelled, and new invoices get none. When you connect again, the webhook in Razorpay needs the new address and secret shown here.')) return;
    setBusy(true);
    try { await api(`/v1/payment-account?expectedRevision=${account!.revision}`, { method: 'DELETE' }); await load(); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Payments</h1>
        <p className="text-sm text-muted-foreground">Let clients pay invoices online with your own Razorpay account. The money goes straight to you.</p>
      </header>
      {error && <div role="alert" className="grid gap-2 text-sm text-destructive">{error}<Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Load the latest</Button></div>}
      {account === undefined && !error && <LoadingLines />}
      {features && !features.payments && <Alert><AlertTitle>Online payments are not set up on this server yet. You can still record payments on invoices by hand.</AlertTitle></Alert>}
      {account?.refused && <Alert variant="destructive"><AlertTitle>Razorpay refused these keys. Make new ones in Razorpay and enter them here.</AlertTitle></Alert>}
      {account?.closing && <Alert><AlertTitle>Disconnecting: open payment links are being cancelled first. Connecting again starts a new connection, with a new webhook address and secret to enter in Razorpay.</AlertTitle></Alert>}
      {account !== undefined && features?.payments && (canManage || account) && <KeysForm key={version} account={account} canManage={canManage} waiting={busy} onSaving={setSaving} onSaved={(a) => { gen.current++; setAccount(a); }} />}
      {account === null && !canManage && <p className="text-sm text-muted-foreground">Not connected. An owner or admin can connect Razorpay.</p>}
      {account?.webhookSecret && <WebhookCard account={account} />}
      {account && canManage && !account.closing && <Button variant="outline" className="w-fit" disabled={busy || saving} onClick={() => void disconnect()}>{busy ? 'Disconnecting…' : 'Disconnect Razorpay'}</Button>}
    </div>
  );
}

function KeysForm({ account, canManage, waiting, onSaving, onSaved }: { account: PaymentAccount | null; canManage: boolean; waiting: boolean; onSaving: (saving: boolean) => void; onSaved: (a: PaymentAccount) => void }) {
  const { error, busy, done, run } = useSave(savePaymentAccountInput);
  const [keyId, setKeyId] = useState(account?.keyId ?? '');
  const [keySecret, setKeySecret] = useState('');
  const [autoLink, setAutoLink] = useState(account?.autoLink ?? true);
  const dirty = keyId !== (account?.keyId ?? '') || keySecret !== '' || (account !== null && (autoLink !== account.autoLink || account.closing));
  useUnloadWarning(dirty && !account?.closing);
  useEffect(() => { onSaving(busy); }, [busy, onSaving]);
  const off = busy || waiting || !canManage;
  function save(e: FormEvent) {
    e.preventDefault();
    void run({ keyId, ...(keySecret && { keySecret }), autoLink, expectedRevision: account?.revision ?? null }, async (data) => {
      const saved = await api<PaymentAccount>('/v1/payment-account', { method: 'PUT', body: data });
      setKeyId(saved.keyId);
      setKeySecret('');
      onSaved(saved);
    });
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Razorpay keys{account && ` (${account.mode === 'live' ? 'live' : 'test mode, no real money moves'})`}</CardTitle>
        <CardDescription>In Razorpay: Account and settings, then API keys. The secret is stored encrypted and never shown again.</CardDescription>
      </CardHeader>
      <CardContent>
        <form method="post" noValidate onSubmit={save} className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Key id" htmlFor="rzp-id"><Input id="rzp-id" autoComplete="off" spellCheck={false} placeholder="rzp_live_…" value={keyId} disabled={off} onChange={(e) => setKeyId(e.target.value)} /></Field>
            {canManage && <Field label={account ? 'New key secret (leave empty to keep)' : 'Key secret'} htmlFor="rzp-secret"><Input id="rzp-secret" type="password" autoComplete="off" value={keySecret} disabled={off} onChange={(e) => setKeySecret(e.target.value)} /></Field>}
          </div>
          <Field label="When an invoice in rupees is issued" htmlFor="rzp-auto">
            <NativeSelect id="rzp-auto" value={autoLink ? 'on' : 'off'} disabled={off} onChange={(e) => setAutoLink(e.target.value === 'on')}><option value="on">Make a payment link for it</option><option value="off">Make no link until someone asks</option></NativeSelect>
          </Field>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {canManage && <div className="flex items-center justify-end gap-3"><SavedNote show={done && !dirty} /><Button type="submit" disabled={busy || waiting || !dirty}>{busy ? 'Checking with Razorpay…' : account && !account.closing ? 'Save' : 'Connect Razorpay'}</Button></div>}
        </form>
      </CardContent>
    </Card>
  );
}

function WebhookCard({ account }: { account: PaymentAccount }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Hear about payments right away</CardTitle>
        <CardDescription>In Razorpay: Account and settings, then Webhooks. Add one with this address and secret, and tick payment_link.paid, payment_link.cancelled, payment_link.expired and refund.processed. Both change when another Razorpay account is connected, or this one is connected again. Without it, a payment can take up to 12 hours to show, and refunds do not show.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <CopyField id="rzp-hook-url" label="Address" value={`${API_URL}/v1/webhooks/razorpay/${account.id}`} />
        <CopyField id="rzp-hook-secret" label="Secret" value={account.webhookSecret!} hidden />
      </CardContent>
    </Card>
  );
}

function CopyField({ id, label, value, hidden }: { id: string; label: string; value: string; hidden?: boolean }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    (document.getElementById(id) as HTMLInputElement | null)?.select();
    await navigator.clipboard?.writeText(value).then(() => setCopied(true), () => {});
  }
  return (
    <div className="flex items-end gap-2">
      <Field label={label} htmlFor={id} className="min-w-0 flex-1"><Input id={id} readOnly type={hidden ? 'password' : 'text'} autoComplete="off" value={value} onFocus={(e) => e.target.select()} className="font-mono text-xs" /></Field>
      <Button variant="outline" size="icon" aria-label={`Copy the ${label.toLowerCase()}`} onClick={() => void copy()}>{copied ? <Check /> : <Copy />}</Button>
    </div>
  );
}
