'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArchiveRestore, Archive, ArrowDown, ArrowUp, ListPlus } from 'lucide-react';
import {
  CUSTOM_TYPES, createCustomFieldInput, type CustomEntity, type CustomField, type CustomType,
} from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api } from '@/lib/api';
import { errorMessage, useSave } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { forgetCustomFields } from '../../custom-fields';
import { LoadingLines } from '../../loading-parts';

const ENTITIES: { value: CustomEntity; label: string }[] = [
  { value: 'contact', label: 'Contacts' }, { value: 'company', label: 'Companies' }, { value: 'lead', label: 'Leads' },
];
const TYPE_LABEL: Record<CustomType, string> = { text: 'Text', number: 'Number', date: 'Date', select: 'Dropdown', checkbox: 'Checkbox' };
/** A key from the label: lowercase words joined by _, starting with a letter. */
const keyOf = (label: string) => {
  const k = label.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '').slice(0, 40);
  return k || 'field';
};
const optionsOf = (text: string) => [...new Set(text.split('\n').map((o) => o.trim()).filter(Boolean))];

/** Settings › Custom fields: owners and admins add their own fields to contacts, companies and leads. */
export default function CustomFieldsPage() {
  const { me } = useSession();
  const manage = me.role === 'owner' || me.role === 'admin';
  const [entity, setEntity] = useState<CustomEntity>('contact');
  const [fields, setFields] = useState<CustomField[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const asked = useRef(0);
  /** The tab shown now: a change that finishes after a switch reloads this one, never the old one. */
  const shown = useRef(entity);

  const load = useCallback(async () => {
    const n = ++asked.current;
    const e = shown.current;
    setFields(null);
    try {
      const found = await api<CustomField[]>(`/v1/custom-fields?entity=${e}`);
      if (n === asked.current && e === shown.current) setFields(found);
    } catch (err) {
      if (n === asked.current && e === shown.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => { shown.current = entity; setError(null); void load(); }, [entity, load]);
  useEffect(() => () => { asked.current += 1; }, []);

  /** One change at a time; the list is read again afterwards so positions stay true. */
  async function change(work: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      forgetCustomFields();
      await load();
      setBusy(false);
    }
  }
  const patch = (f: CustomField, body: object) => api(`/v1/custom-fields/${f.id}`, { method: 'PATCH', body });

  async function move(i: number, by: -1 | 1) {
    const list = fields?.filter((f) => !f.archived) ?? [];
    const a = list[i];
    const b = list[i + by];
    if (!a || !b) return;
    // Swap the two positions; equal ones (from older data) get distinct ones.
    const [pa, pb] = a.position === b.position ? [i + by, i] : [b.position, a.position];
    await change(async () => { await patch(a, { position: pa }); await patch(b, { position: pb }); });
  }

  const live = fields?.filter((f) => !f.archived) ?? [];
  const archived = fields?.filter((f) => f.archived) ?? [];
  return (
    <div className="grid gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Custom fields</h1>
        <p className="text-sm text-muted-foreground">Add your own fields to contacts, companies and leads. They show on every form at once.</p>
      </header>

      <div role="group" aria-label="Record type" className="flex gap-2">
        {ENTITIES.map((e) => (
          <Button key={e.value} aria-pressed={entity === e.value} variant={entity === e.value ? 'default' : 'outline'} size="sm"
            onClick={() => setEntity(e.value)}>{e.label}</Button>
        ))}
      </div>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}
      {!manage && <Alert><AlertTitle>Only owners and admins add or change fields.</AlertTitle></Alert>}
      {manage && <NewField key={entity} entity={entity} disabled={busy} onMade={() => change(async () => {})} />}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Fields</CardTitle>
          <CardDescription>Archiving hides a field and keeps the values already saved. Restore it any time.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-2">
          {fields === null ? <LoadingLines />
            : !live.length ? <p className="text-sm text-muted-foreground">No fields yet.</p>
            : live.map((f, i) => (
              <FieldRow key={f.id} field={f} manage={manage} disabled={busy}
                onRename={(label) => change(() => patch(f, { label }))}
                onOptions={(options) => change(() => patch(f, { options }))}
                onUp={i > 0 ? () => move(i, -1) : undefined}
                onDown={i < live.length - 1 ? () => move(i, 1) : undefined}
                onArchive={() => change(() => patch(f, { archived: true }))} />
            ))}
          {archived.length > 0 && (
            <div className="mt-4 grid gap-2 border-t pt-4">
              <p className="text-sm font-medium text-muted-foreground">Archived</p>
              {archived.map((f) => (
                <div key={f.id} className="flex items-center justify-between gap-2 text-sm">
                  <span>{f.label} <span className="text-muted-foreground">· {TYPE_LABEL[f.type]}</span></span>
                  {manage && <Button variant="outline" size="sm" disabled={busy} onClick={() => change(() => patch(f, { archived: false }))}><ArchiveRestore /> Restore</Button>}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function FieldRow({ field: f, manage, disabled, onRename, onOptions, onUp, onDown, onArchive }: {
  field: CustomField; manage: boolean; disabled: boolean;
  onRename: (label: string) => void; onOptions: (options: string[]) => void;
  onUp?: () => void; onDown?: () => void; onArchive: () => void;
}) {
  const [label, setLabel] = useState(f.label);
  const [options, setOptions] = useState(f.options.join('\n'));
  useEffect(() => { setLabel(f.label); setOptions(f.options.join('\n')); }, [f.label, f.options]);
  const id = `field-${f.id}`;
  const newOptions = optionsOf(options);
  const optionsChanged = newOptions.join('\n') !== f.options.join('\n');
  return (
    <div className="grid gap-2 rounded-md border p-3">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Label" htmlFor={`${id}-label`} className="min-w-48 flex-1">
          <Input id={`${id}-label`} value={label} maxLength={80} disabled={!manage || disabled} onChange={(e) => setLabel(e.target.value)} />
        </Field>
        <Badge variant="secondary" className="mb-2">{TYPE_LABEL[f.type]}</Badge>
        <code className="mb-2 text-xs text-muted-foreground">{f.key}</code>
        {manage && (
          <div className="flex gap-1">
            {label.trim() && label.trim() !== f.label && <Button size="sm" disabled={disabled} onClick={() => onRename(label.trim())}>Save</Button>}
            <Button variant="ghost" size="icon" aria-label={`Move ${f.label} up`} disabled={disabled || !onUp} onClick={onUp}><ArrowUp /></Button>
            <Button variant="ghost" size="icon" aria-label={`Move ${f.label} down`} disabled={disabled || !onDown} onClick={onDown}><ArrowDown /></Button>
            <Button variant="ghost" size="icon" aria-label={`Archive ${f.label}`} disabled={disabled} onClick={onArchive}><Archive /></Button>
          </div>
        )}
      </div>
      {f.type === 'select' && (
        <div className="grid gap-2">
          <Field label="Options" htmlFor={`${id}-options`} hint="One per line. Records keep a removed option until changed.">
            <Textarea id={`${id}-options`} value={options} rows={3} disabled={!manage || disabled} onChange={(e) => setOptions(e.target.value)} />
          </Field>
          {manage && optionsChanged && newOptions.length > 0 && (
            <div><Button size="sm" disabled={disabled} onClick={() => onOptions(newOptions)}>Save options</Button></div>
          )}
        </div>
      )}
    </div>
  );
}

function NewField({ entity, disabled, onMade }: { entity: CustomEntity; disabled: boolean; onMade: () => Promise<void> }) {
  const { error, busy, run } = useSave(createCustomFieldInput);
  const [type, setType] = useState<CustomType>('text');
  // One id per field being added, so a retried create returns the same field.
  const pending = useRef(uuidv7());

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const label = String(f.get('label') ?? '').trim();
    const raw = {
      id: pending.current, entity, key: keyOf(label), label, type,
      ...(type === 'select' && { options: optionsOf(String(f.get('options') ?? '')) }),
    };
    void run(raw, async (data) => {
      await api<CustomField>('/v1/custom-fields', { method: 'POST', body: data });
      pending.current = uuidv7();
      form.reset();
      setType('text');
      await onMade();
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base"><ListPlus className="size-4" aria-hidden /> Add a field</CardTitle>
      </CardHeader>
      <CardContent>
        <form method="post" onSubmit={submit} noValidate className="grid gap-4">
          <fieldset disabled={disabled || busy} className="grid gap-4 sm:grid-cols-2">
            <Field label="Label" htmlFor="new-field-label">
              <Input id="new-field-label" name="label" required maxLength={80} autoComplete="off" placeholder="Budget" />
            </Field>
            <Field label="Type" htmlFor="new-field-type">
              <NativeSelect id="new-field-type" value={type} onChange={(e) => setType(e.target.value as CustomType)}>
                {CUSTOM_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
              </NativeSelect>
            </Field>
            {type === 'select' && (
              <div className="sm:col-span-2">
                <Field label="Options" htmlFor="new-field-options" hint="One per line">
                  <Textarea id="new-field-options" name="options" rows={3} placeholder={'Gold\nSilver\nBronze'} />
                </Field>
              </div>
            )}
          </fieldset>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex justify-end"><Button type="submit" disabled={disabled || busy}>{busy ? 'Adding…' : 'Add field'}</Button></div>
        </form>
      </CardContent>
    </Card>
  );
}
