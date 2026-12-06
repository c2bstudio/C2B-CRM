'use client';

import { type FormEvent } from 'react';
import { createContactInput, type Contact, type CreateContactInput, type Member } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { useSave } from '@/lib/save';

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
  /** Extra buttons beside Save, such as Cancel. */
  children?: React.ReactNode;
}

export function ContactForm({ contact, members, defaultOwner, submitLabel, disabled, onSubmit, children }: Props) {
  const { error, busy, run } = useSave(createContactInput);
  const id = contact?.id ?? 'new';

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const raw = Object.fromEntries(['name', 'email', 'phone', 'ownerId', 'source'].map((k) => [k, f.get(k)]));
    // An empty owner means nobody; the schema wants null, not "".
    if (!raw.ownerId) raw.ownerId = null;
    void run(raw, onSubmit);
  }

  return (
    <form method="post" onSubmit={submit} noValidate className="grid gap-4">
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
        <Field label="Owner" htmlFor={`${id}-owner`} hint="Who looks after this contact">
          {/* Keyed on the list: drawn before the team loads, the saved owner has no
              option yet, and saving would then clear it. */}
          <NativeSelect key={members.length} id={`${id}-owner`} name="ownerId" defaultValue={contact ? (contact.ownerId ?? '') : (defaultOwner ?? '')}>
            <option value="">Nobody yet</option>
            {members.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
            {/* Someone no longer in the list (or the list failed): keep them rather than clear them. */}
            {contact?.ownerId && !members.some((m) => m.userId === contact.ownerId) && <option value={contact.ownerId}>Current owner</option>}
          </NativeSelect>
        </Field>
        <Field label="Source" htmlFor={`${id}-source`} hint="How they found you">
          <Input id={`${id}-source`} name="source" list={`${id}-sources`} defaultValue={contact?.source ?? ''} autoComplete="off" />
        </Field>
        <datalist id={`${id}-sources`}>{SOURCES.map((s) => <option key={s} value={s} />)}</datalist>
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
