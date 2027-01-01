'use client';

import { useState, type FormEvent } from 'react';
import { createCompanyInput, type Company, type CreateCompanyInput, type Member } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { useSave } from '@/lib/save';
import { CustomInputs, readCustom, useCustomFields } from '../custom-fields';

interface Props {
  /** The company being edited; absent when adding one. */
  company?: Company;
  members: Member[];
  defaultOwner?: string;
  submitLabel: string;
  disabled?: boolean;
  /** Gets the checked values; throws to show an error. */
  onSubmit: (data: CreateCompanyInput) => Promise<void>;
  /** Something was typed or picked. */
  onDirty?: () => void;
  children?: React.ReactNode;
}

export function CompanyForm({ company, members, defaultOwner, submitLabel, disabled, onSubmit, onDirty, children }: Props) {
  const { error, busy, run } = useSave(createCompanyInput);
  const { fields, touched } = useCustomFields('company');
  const id = company?.id ?? 'new-company';
  // Held in state, so the team list arriving later never resets a choice; owners not in it stay pickable.
  const initialOwner = company ? (company.ownerId ?? '') : (defaultOwner ?? '');
  const [owner, setOwner] = useState(initialOwner);
  const unlisted = [...new Set([initialOwner, owner])].filter((o) => o && !members.some((m) => m.userId === o));

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const text = (k: string) => String(f.get(k) ?? '');
    void run({
      name: text('name'), domain: text('domain'), phone: text('phone'), gstin: text('gstin'),
      // Parts this form has no field for (set elsewhere) are kept.
      address: { ...company?.address, city: text('city'), state: text('state'), country: text('country') },
      ownerId: text('ownerId') || null,
      custom: readCustom(f, fields, touched, company?.custom),
    }, onSubmit);
  }

  const a = company?.address ?? {};
  return (
    <form method="post" onSubmit={submit} onChange={onDirty} noValidate className="grid gap-4">
      <fieldset disabled={disabled || busy} className="grid gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <Field label="Company name" htmlFor={`${id}-name`}>
            <Input id={`${id}-name`} name="name" required defaultValue={company?.name} autoComplete="off" placeholder="Acme Traders" />
          </Field>
        </div>
        <Field label="Website domain" htmlFor={`${id}-domain`} hint="Pasting the full address is fine">
          <Input id={`${id}-domain`} name="domain" defaultValue={company?.domain ?? ''} autoComplete="off" placeholder="acme.in" />
        </Field>
        <Field label="Phone" htmlFor={`${id}-phone`} hint="With country code">
          <Input id={`${id}-phone`} name="phone" type="tel" defaultValue={company?.phone ?? ''} autoComplete="off" placeholder="+91 80 4000 1234" />
        </Field>
        <Field label="GSTIN" htmlFor={`${id}-gstin`} hint="Optional">
          <Input id={`${id}-gstin`} name="gstin" defaultValue={company?.gstin ?? ''} autoComplete="off" className="uppercase" placeholder="29ABCDE1234F1Z5" />
        </Field>
        <Field label="Owner" htmlFor={`${id}-owner`} hint="Who looks after this account">
          <NativeSelect id={`${id}-owner`} name="ownerId" value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="">Nobody yet</option>
            {members.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
            {unlisted.map((o) => <option key={o} value={o}>{o === initialOwner ? (company ? 'Current owner' : 'You') : 'Selected owner'}</option>)}
          </NativeSelect>
        </Field>
        <Field label="City" htmlFor={`${id}-city`}>
          <Input id={`${id}-city`} name="city" defaultValue={a.city ?? ''} autoComplete="off" />
        </Field>
        <Field label="State" htmlFor={`${id}-state`}>
          <Input id={`${id}-state`} name="state" defaultValue={a.state ?? ''} autoComplete="off" />
        </Field>
        <Field label="Country" htmlFor={`${id}-country`}>
          <Input id={`${id}-country`} name="country" defaultValue={a.country ?? ''} autoComplete="off" placeholder="India" />
        </Field>
        <CustomInputs fields={fields} touched={touched} values={company?.custom} idPrefix={id} />
      </fieldset>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!disabled && (
        <div className="flex flex-wrap justify-end gap-2">
          {children}
          <Button type="submit" disabled={busy}>{busy ? 'Saving…' : submitLabel}</Button>
        </div>
      )}
    </form>
  );
}
