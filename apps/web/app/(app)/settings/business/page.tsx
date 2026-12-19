'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Building, Landmark, MapPin } from 'lucide-react';
import { CURRENCIES, INDUSTRIES, updateBusinessInput, type BusinessProfile } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
import { errorMessage, SavedNote, useSave, useTimeZones } from '@/lib/save';
import { useSession } from '@/lib/session';

type Saved = (next: BusinessProfile, fields: readonly (keyof BusinessProfile)[]) => void;
interface CardProps { business: BusinessProfile; canEdit: boolean; onSaved: Saved }

const CURRENCY_NAMES: Record<string, string> = {
  INR: 'Indian rupee', USD: 'US dollar', EUR: 'Euro', GBP: 'British pound', AED: 'UAE dirham',
  SGD: 'Singapore dollar', AUD: 'Australian dollar', CAD: 'Canadian dollar',
};

export default function BusinessPage() {
  const { me, refresh } = useSession();
  const canEdit = me.role === 'owner' || me.role === 'admin';
  // Kept with the workspace it came from, like Home: a switch that does not
  // reload the page never shows another workspace's details.
  const [state, setState] = useState<{ ws: string; business: BusinessProfile } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const ws = me.workspace.id;

  useEffect(() => {
    let live = true;
    api<BusinessProfile>('/v1/business').then(
      (business) => live && setState({ ws, business }),
      (err: unknown) => live && setLoadError(errorMessage(err)),
    );
    return () => { live = false; };
  }, [ws]);

  const business = state?.ws === ws ? state.business : null;
  if (!business) return <p className="text-muted-foreground" role={loadError ? 'alert' : undefined}>{loadError ?? 'Loading business details…'}</p>;

  // Each card takes back only its own fields, so two saves answering in either order cannot undo each other.
  const saved: Saved = (next, fields) => {
    setState((s) => {
      // An answer older than what the page holds cannot replace fields confirmed at a newer revision.
      if (!s || s.ws !== ws || next.revision < s.business.revision) return s;
      // Adopt the server's revision only if nothing outside this card differs from what the page shows;
      // otherwise the page stays stale, so a later save of unseen fields gets business_changed.
      const unseen = (Object.keys(next) as (keyof BusinessProfile)[])
        .some((k) => k !== 'revision' && !fields.includes(k) && JSON.stringify(next[k]) !== JSON.stringify(s.business[k]));
      return { ws, business: {
        ...s.business, ...Object.fromEntries(fields.map((f) => [f, next[f]])),
        revision: unseen ? s.business.revision : next.revision,
      } };
    });
    if (fields.includes('name')) void refresh();      // the sidebar shows the name
  };
  const place = [business.address.city, business.address.state].filter(Boolean).join(', ');

  return (
    <div className="grid max-w-3xl gap-6">
      <section className="flex flex-wrap items-center gap-4 rounded-xl border bg-card p-5">
        <div aria-hidden className="grid size-16 shrink-0 place-items-center rounded-xl bg-brand text-2xl font-semibold text-brand-foreground">
          {business.name[0]?.toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-semibold">{business.name}</h1>
          <p className="truncate text-sm text-muted-foreground">
            {[business.industry, place, business.website?.replace(/^https?:\/\//, '')].filter(Boolean).join(' · ') || 'Add your details so clients see who they work with.'}
          </p>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <Badge variant={business.gstin ? 'success' : 'outline'}>{business.gstin ? 'GST registered' : 'No GSTIN'}</Badge>
          <Badge variant="outline">{business.currency}</Badge>
        </div>
      </section>

      {!canEdit && (
        <p className="rounded-lg border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
          Only owners and admins can change the business details. Ask one of them if something is out of date.
        </p>
      )}

      <DetailsCard business={business} canEdit={canEdit} onSaved={saved} />
      <AddressCard business={business} canEdit={canEdit} onSaved={saved} />
      <TaxCard business={business} canEdit={canEdit} onSaved={saved} />
    </div>
  );
}

const patch = (data: unknown) => api<BusinessProfile>('/v1/business', { method: 'PATCH', body: data });

/**
 * Only the fields this person changed. Sending the whole card would put back
 * any field someone else saved since this page loaded.
 */
function changedOnly<T extends object>(data: T, business: BusinessProfile): Partial<T> {
  return Object.fromEntries(Object.entries(data).filter(([k, v]) => v !== (business[k as keyof BusinessProfile] ?? null))) as Partial<T>;
}

/**
 * Saving for one card. Sends what changed, plus any field from a save whose
 * answer never came (it may have been stored, so "unchanged" proves nothing).
 * `version` changes after each save: the form redraws with what the server
 * now holds, not what was typed, so the next comparison starts from that.
 */
function useCardSave(business: BusinessProfile, onSaved: Saved) {
  const unsure = useRef(new Set<string>());
  const [version, setVersion] = useState(0);
  async function send<T extends object>(data: T, fields: readonly (keyof BusinessProfile)[]) {
    const body: Record<string, unknown> = changedOnly(data, business);
    for (const k of unsure.current) if (k in data) body[k] = data[k as keyof T];
    for (const k of Object.keys(body)) unsure.current.add(k);
    // A save from a stale page is refused (business_changed) rather than overwriting another person's edit.
    onSaved(await patch({ ...body, expectedRevision: business.revision }), fields);
    unsure.current.clear();
    setVersion((v) => v + 1);
  }
  return { version, send };
}

function SaveFooter({ canEdit, busy, done, label }: { canEdit: boolean; busy: boolean; done: boolean; label: string }) {
  if (!canEdit) return null;
  return (
    <CardFooter className="justify-between gap-3">
      <SavedNote show={done} />
      <Button type="submit" disabled={busy}>{busy ? 'Saving…' : label}</Button>
    </CardFooter>
  );
}

function DetailsCard({ business, canEdit, onSaved }: CardProps) {
  const { error, busy, done, run } = useSave(updateBusinessInput);
  const { version, send } = useCardSave(business, onSaved);
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const fields = ['name', 'legalName', 'industry', 'website', 'email', 'phone'] as const;
    void run(Object.fromEntries(fields.map((k) => [k, f.get(k)])), (data) => send(data, fields));
  }
  return (
    <Card>
      <form method="post" onSubmit={submit} noValidate>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Building className="size-5 text-muted-foreground" aria-hidden /> Business details</CardTitle>
          <CardDescription>Shown to clients on invoices, proposals and the client portal.</CardDescription>
        </CardHeader>
        <CardContent>
          {/* Only the fields redraw after a save (keyed), so the Save button keeps focus; they are locked while saving, so nothing typed meanwhile is lost. */}
          <fieldset key={version} disabled={!canEdit || busy} className="grid gap-4 sm:grid-cols-2">
            <Field label="Business name" htmlFor="name" hint="What your team and clients call you.">
              <Input id="name" name="name" defaultValue={business.name} autoComplete="organization" required />
            </Field>
            <Field label="Legal name" htmlFor="legalName" hint="As registered, for invoices. Optional.">
              <Input id="legalName" name="legalName" defaultValue={business.legalName ?? ''} />
            </Field>
            <Field label="Industry" htmlFor="industry" hint="Pick one or type your own.">
              <Input id="industry" name="industry" list="industries" defaultValue={business.industry ?? ''} />
            </Field>
            <datalist id="industries">{INDUSTRIES.map((i) => <option key={i} value={i} />)}</datalist>
            <Field label="Website" htmlFor="website" hint="For example yourstudio.in">
              <Input id="website" name="website" type="url" inputMode="url" defaultValue={business.website ?? ''} placeholder="yourstudio.in" />
            </Field>
            <Field label="Business email" htmlFor="email" hint="Where clients reply to invoices.">
              <Input id="email" name="email" type="email" defaultValue={business.email ?? ''} autoComplete="email" />
            </Field>
            <Field label="Business phone" htmlFor="phone" hint="With country code, for example +91 80 4000 1234">
              <Input id="phone" name="phone" type="tel" defaultValue={business.phone ?? ''} autoComplete="tel" />
            </Field>
          </fieldset>
          {error && <p role="alert" className="mt-4 text-sm text-destructive">{error}</p>}
        </CardContent>
        <SaveFooter canEdit={canEdit} busy={busy} done={done} label="Save details" />
      </form>
    </Card>
  );
}

function AddressCard({ business, canEdit, onSaved }: CardProps) {
  const { error, busy, done, run } = useSave(updateBusinessInput);
  const { version, send } = useCardSave(business, onSaved);
  const a = business.address;
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const parts = ['line1', 'line2', 'city', 'state', 'postalCode', 'country'] as const;
    void run({ address: Object.fromEntries(parts.map((k) => [k, String(f.get(k) ?? '')])) },
      (data) => send(data, ['address']));
  }
  return (
    <Card>
      <form method="post" onSubmit={submit} noValidate>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><MapPin className="size-5 text-muted-foreground" aria-hidden /> Address</CardTitle>
          <CardDescription>Your registered or office address, printed on invoices.</CardDescription>
        </CardHeader>
        <CardContent>
          {/* Only the fields redraw after a save (keyed), so the Save button keeps focus; they are locked while saving, so nothing typed meanwhile is lost. */}
          <fieldset key={version} disabled={!canEdit || busy} className="grid gap-4 sm:grid-cols-2">
            <Field label="Address line 1" htmlFor="line1">
              <Input id="line1" name="line1" defaultValue={a.line1 ?? ''} autoComplete="address-line1" />
            </Field>
            <Field label="Address line 2" htmlFor="line2" hint="Optional">
              <Input id="line2" name="line2" defaultValue={a.line2 ?? ''} autoComplete="address-line2" />
            </Field>
            <Field label="City" htmlFor="city">
              <Input id="city" name="city" defaultValue={a.city ?? ''} autoComplete="address-level2" />
            </Field>
            <Field label="State" htmlFor="state">
              <Input id="state" name="state" defaultValue={a.state ?? ''} autoComplete="address-level1" />
            </Field>
            <Field label="PIN / postal code" htmlFor="postalCode">
              <Input id="postalCode" name="postalCode" defaultValue={a.postalCode ?? ''} autoComplete="postal-code" inputMode="numeric" />
            </Field>
            <Field label="Country" htmlFor="country">
              <Input id="country" name="country" defaultValue={a.country ?? ''} placeholder="India" autoComplete="country-name" />
            </Field>
          </fieldset>
          {error && <p role="alert" className="mt-4 text-sm text-destructive">{error}</p>}
        </CardContent>
        <SaveFooter canEdit={canEdit} busy={busy} done={done} label="Save address" />
      </form>
    </Card>
  );
}

function TaxCard({ business, canEdit, onSaved }: CardProps) {
  const { error, busy, done, run } = useSave(updateBusinessInput);
  const { version, send } = useCardSave(business, onSaved);
  const zones = useTimeZones(business.timezone);
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const fields = ['gstin', 'currency', 'timezone'] as const;
    void run(Object.fromEntries(fields.map((k) => [k, f.get(k)])), (data) => send(data, fields));
  }
  return (
    <Card>
      <form method="post" onSubmit={submit} noValidate>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Landmark className="size-5 text-muted-foreground" aria-hidden /> Tax and region</CardTitle>
          <CardDescription>Used for invoice totals, due dates and reminders.</CardDescription>
        </CardHeader>
        <CardContent>
          {/* Only the fields redraw after a save (keyed), so the Save button keeps focus; they are locked while saving, so nothing typed meanwhile is lost. */}
          <fieldset key={version} disabled={!canEdit || busy} className="grid gap-4 sm:grid-cols-2">
            <Field label="GSTIN" htmlFor="gstin" hint="15 characters, for example 29ABCDE1234F1Z5. Leave empty if not registered.">
              <Input id="gstin" name="gstin" defaultValue={business.gstin ?? ''} autoCapitalize="characters" maxLength={15} className="uppercase" />
            </Field>
            <Field label="Currency" htmlFor="currency" hint="For new invoices and reports.">
              <NativeSelect id="currency" name="currency" defaultValue={business.currency}>
                {CURRENCIES.map((c) => <option key={c} value={c}>{c} · {CURRENCY_NAMES[c]}</option>)}
              </NativeSelect>
            </Field>
            <Field label="Time zone" htmlFor="timezone" hint="The workspace's clock. People can choose their own in their profile.">
              <NativeSelect id="timezone" name="timezone" defaultValue={business.timezone}>
                {zones.map((z) => <option key={z} value={z}>{z.replaceAll('_', ' ')}</option>)}
              </NativeSelect>
            </Field>
          </fieldset>
          {error && <p role="alert" className="mt-4 text-sm text-destructive">{error}</p>}
        </CardContent>
        <SaveFooter canEdit={canEdit} busy={busy} done={done} label="Save tax and region" />
      </form>
    </Card>
  );
}
