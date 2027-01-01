'use client';

import { useState, type FormEvent } from 'react';
import { createContactInput, type Contact, type CreateContactInput, type Member } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { useSave } from '@/lib/save';
import { CompanyPicker } from './contact-picker';
import { CustomInputs, readCustom, useCustomFields } from '../custom-fields';

/** Where people say a contact came from; any short text is accepted. */
const SOURCES = ['Referral', 'Website', 'Instagram', 'Facebook', 'LinkedIn', 'Google', 'Walk-in', 'Event', 'Cold outreach'];

interface Props {
  /** The contact being edited; absent when adding one. */
  contact?: Contact;
  members: Member[];
  defaultOwner?: string;
  submitLabel: string;
  disabled?: boolean;
  /** Gets the checked values; throws to show an error. */
  onSubmit: (data: CreateContactInput) => Promise<void>;
  /** Something was typed or picked. */
  onDirty?: () => void;
  /** Extra buttons beside Save, such as Cancel. */
  children?: React.ReactNode;
}

export function ContactForm({ contact, members, defaultOwner, submitLabel, disabled, onSubmit, onDirty, children }: Props) {
  const { error, busy, run } = useSave(createContactInput);
  const { fields, touched } = useCustomFields('contact');
  const id = contact?.id ?? 'new';
  // Held in state: the team list arriving later must not reset a choice already made.
  const initialOwner = contact ? (contact.ownerId ?? '') : (defaultOwner ?? '');
  const [owner, setOwner] = useState(initialOwner);
  // Owners not in the team list (still loading, failed, or they left): the
  // starting one stays pickable even after another choice, and so does the current one.
  const [company, setCompany] = useState(contact?.companyId ?? '');
  const unlisted = [...new Set([initialOwner, owner])].filter((o) => o && !members.some((m) => m.userId === o));

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const raw: Record<string, unknown> = Object.fromEntries(['name', 'email', 'phone', 'instagram', 'linkedin', 'companyId', 'ownerId', 'source'].map((k) => [k, f.get(k)]));
    // An empty owner means nobody; the schema wants null, not "".
    if (!raw.ownerId) raw.ownerId = null;
    // The picker is not a form field; its choice is in state. An edit sends the
    // company only when it changed here, so it never re-sends a stale one.
    raw.companyId = company || null;
    if (contact && raw.companyId === contact.companyId) delete raw.companyId;
    raw.custom = readCustom(f, fields, touched, contact?.custom);
    void run(raw, onSubmit);
  }

  return (
    <form method="post" onSubmit={submit} onChange={onDirty} noValidate className="grid gap-4">
      <fieldset disabled={disabled || busy} className="grid gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <Field label="Name" htmlFor={`${id}-name`}>
            <Input id={`${id}-name`} name="name" required defaultValue={contact?.name} autoComplete="off" placeholder="Priya Sharma" />
          </Field>
        </div>
        <Field label="Email" htmlFor={`${id}-email`}>
          <Input id={`${id}-email`} name="email" type="email" defaultValue={contact?.email ?? ''} autoComplete="off" placeholder="priya@company.com" />
        </Field>
        <Field label="Phone" htmlFor={`${id}-phone`} hint="With country code">
          <Input id={`${id}-phone`} name="phone" type="tel" defaultValue={contact?.phone ?? ''} autoComplete="off" placeholder="+91 98000 00000" />
        </Field>
        <Field label="Instagram" htmlFor={`${id}-instagram`} hint="User name or link">
          <Input id={`${id}-instagram`} name="instagram" defaultValue={contact?.instagram ?? ''} autoComplete="off" placeholder="@studio.name" />
        </Field>
        <Field label="LinkedIn" htmlFor={`${id}-linkedin`} hint="Link to their profile">
          <Input id={`${id}-linkedin`} name="linkedin" defaultValue={contact?.linkedin ?? ''} autoComplete="off" placeholder="linkedin.com/in/name" />
        </Field>
        <Field label="Company" htmlFor={`${id}-company`} hint="Where they work">
          <CompanyPicker id={`${id}-company`} value={company} onChange={(v) => { setCompany(v); onDirty?.(); }} disabled={disabled || busy} emptyLabel="No company" />
        </Field>
        <Field label="Owner" htmlFor={`${id}-owner`} hint="Who looks after this contact">
          <NativeSelect id={`${id}-owner`} name="ownerId" value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="">Nobody yet</option>
            {members.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
            {/* Not in the list yet (still loading, failed, or they left): keep them
                selectable, or the form would send no owner and clear it. */}
            {unlisted.map((o) => <option key={o} value={o}>{o === initialOwner ? (contact ? 'Current owner' : 'You') : 'Selected owner'}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Source" htmlFor={`${id}-source`} hint="How they found you">
          <Input id={`${id}-source`} name="source" list={`${id}-sources`} defaultValue={contact?.source ?? ''} autoComplete="off" />
        </Field>
        <datalist id={`${id}-sources`}>{SOURCES.map((s) => <option key={s} value={s} />)}</datalist>
        <CustomInputs fields={fields} touched={touched} values={contact?.custom} idPrefix={id} />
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
