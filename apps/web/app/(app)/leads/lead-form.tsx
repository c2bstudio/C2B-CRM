'use client';

import { useState, type FormEvent } from 'react';
import { createLeadInput, workingLeadStatus, type CreateLeadInput, type Lead, type Member } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { useSave } from '@/lib/save';
import { STATUS_LABEL } from './status';
import { CustomInputs, readCustom, useCustomFields } from '../custom-fields';

const SOURCES = ['Website', 'Referral', 'Instagram', 'Facebook', 'LinkedIn', 'Google', 'WhatsApp', 'Walk-in', 'Event', 'Cold outreach'];
const FIELDS = ['name', 'email', 'phone', 'instagram', 'linkedin', 'companyName', 'source', 'status', 'score', 'ownerId', 'notes'] as const;

interface Props {
  /** The lead being edited; absent when adding one. */
  lead?: Lead;
  members: Member[];
  defaultOwner?: string;
  submitLabel: string;
  disabled?: boolean;
  /** Gets the checked values; throws to show an error. */
  onSubmit: (data: CreateLeadInput) => Promise<void>;
  /** Called on the first change after the form (re)mounts: there are unsaved edits. */
  onDirty?: () => void;
  children?: React.ReactNode;
}

export function LeadForm({ lead, members, defaultOwner, submitLabel, disabled, onSubmit, onDirty, children }: Props) {
  const { error, busy, run } = useSave(createLeadInput);
  const { fields, touched } = useCustomFields('lead');
  const id = lead?.id ?? 'new';
  const converted = lead?.status === 'converted';
  // Held in state: the team list arriving later must not reset a choice already made.
  const initialOwner = lead ? (lead.ownerId ?? '') : (defaultOwner ?? '');
  const [owner, setOwner] = useState(initialOwner);
  const unlisted = [...new Set([initialOwner, owner])].filter((o) => o && !members.some((m) => m.userId === o));

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const raw: Record<string, unknown> = Object.fromEntries(FIELDS.map((k) => [k, f.get(k)]));
    if (!raw.ownerId) raw.ownerId = null;
    // A converted lead keeps its status (the field is not shown). An edit sends
    // the status only when it was changed here, so saving notes on a lead a
    // teammate converted meanwhile still works.
    if (converted || raw.status === null || (lead && raw.status === lead.status)) delete raw.status;
    const score = String(raw.score ?? '').trim();
    raw.score = score === '' ? null : Number(score);
    raw.custom = readCustom(f, fields, touched, lead?.custom);
    void run(raw, onSubmit);
  }

  return (
    <form method="post" onSubmit={submit} onChange={onDirty} noValidate className="grid gap-4">
      <fieldset disabled={disabled || busy} className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" htmlFor={`${id}-name`}>
          <Input id={`${id}-name`} name="name" required defaultValue={lead?.name} autoComplete="off" placeholder="Ravi Kumar" />
        </Field>
        <Field label="Company" htmlFor={`${id}-company`} hint="Where they work, if known">
          <Input id={`${id}-company`} name="companyName" defaultValue={lead?.companyName ?? ''} autoComplete="off" placeholder="Kumar Exports" />
        </Field>
        <Field label="Email" htmlFor={`${id}-email`}>
          <Input id={`${id}-email`} name="email" type="email" defaultValue={lead?.email ?? ''} autoComplete="off" placeholder="ravi@company.com" />
        </Field>
        <Field label="Phone" htmlFor={`${id}-phone`} hint="With country code">
          <Input id={`${id}-phone`} name="phone" type="tel" defaultValue={lead?.phone ?? ''} autoComplete="off" placeholder="+91 98000 00000" />
        </Field>
        <Field label="Instagram" htmlFor={`${id}-instagram`} hint="User name or link">
          <Input id={`${id}-instagram`} name="instagram" defaultValue={lead?.instagram ?? ''} autoComplete="off" placeholder="@studio.name" />
        </Field>
        <Field label="LinkedIn" htmlFor={`${id}-linkedin`} hint="Link to their profile">
          <Input id={`${id}-linkedin`} name="linkedin" defaultValue={lead?.linkedin ?? ''} autoComplete="off" placeholder="linkedin.com/in/name" />
        </Field>
        {!converted && (
          <Field label="Status" htmlFor={`${id}-status`}>
            <NativeSelect id={`${id}-status`} name="status" defaultValue={lead?.status ?? 'new'}>
              {workingLeadStatus.options.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
            </NativeSelect>
          </Field>
        )}
        <Field label="Owner" htmlFor={`${id}-owner`} hint="Who follows up">
          <NativeSelect id={`${id}-owner`} name="ownerId" value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="">Nobody yet</option>
            {members.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
            {unlisted.map((o) => <option key={o} value={o}>{o === initialOwner ? (lead ? 'Current owner' : 'You') : 'Selected owner'}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Source" htmlFor={`${id}-source`} hint="How they found you">
          <Input id={`${id}-source`} name="source" list={`${id}-sources`} defaultValue={lead?.source ?? ''} autoComplete="off" />
        </Field>
        <datalist id={`${id}-sources`}>{SOURCES.map((s) => <option key={s} value={s} />)}</datalist>
        <Field label="Score" htmlFor={`${id}-score`} hint="0 to 100; higher is warmer">
          <Input id={`${id}-score`} name="score" type="number" min={0} max={100} step={1} inputMode="numeric" defaultValue={lead?.score ?? ''} />
        </Field>
        <CustomInputs fields={fields} touched={touched} values={lead?.custom} idPrefix={id} />
        <div className="sm:col-span-2">
          <Field label="Notes" htmlFor={`${id}-notes`}>
            <Textarea id={`${id}-notes`} name="notes" defaultValue={lead?.notes ?? ''} maxLength={5000} placeholder="What they asked for, when to call back…" />
          </Field>
        </div>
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
