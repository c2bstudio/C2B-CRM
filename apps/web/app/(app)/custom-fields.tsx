'use client';

import { useEffect, useRef, useState } from 'react';
import type { CustomEntity, CustomField, CustomFilterApplied, CustomValue } from '@c2b/schemas';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api, ApiFailure } from '@/lib/api';
import { useSession } from '@/lib/session';

// One request per person, workspace and record type per page load, so another
// sign-in or workspace never sees these; the settings screen clears it after a change.
const cache = new Map<string, Promise<CustomField[]>>();
export const forgetCustomFields = () => cache.clear();

function fetchFields(scope: string, entity: CustomEntity): Promise<CustomField[]> {
  const key = `${scope}:${entity}`;
  let p = cache.get(key);
  if (!p) {
    p = api<CustomField[]>(`/v1/custom-fields?entity=${entity}`);
    // A failed load is not kept: the next form tries again.
    p.catch(() => cache.delete(key));
    cache.set(key, p);
  }
  return p;
}

/**
 * The record type's live fields, in order (empty while loading or if the load
 * failed: the form still works), the keys the person has edited, and whether
 * the load is done, for screens that must not go on without the fields.
 */
export function useCustomFields(entity: CustomEntity): { fields: CustomField[]; touched: Set<string>; status: 'loading' | 'ready' | 'failed' } {
  const touched = useRef(new Set<string>()).current;
  const { me } = useSession();
  const scope = `${me.user.id}:${me.workspace.id}`;
  const [fields, setFields] = useState<CustomField[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEffect(() => {
    let here = true;
    setFields([]);
    setStatus('loading');
    fetchFields(scope, entity).then(
      (all) => { if (here) { setFields(all.filter((f) => !f.archived)); setStatus('ready'); } },
      () => { if (here) setStatus('failed'); },
    );
    return () => { here = false; };
  }, [scope, entity]);
  return { fields, touched, status };
}

const name = (key: string) => `custom.${key}`;

/** Inputs for the custom fields, named custom.<key> inside the surrounding form. */
export function CustomInputs({ fields, touched, values, idPrefix }: {
  fields: CustomField[]; touched: Set<string>; values?: Record<string, CustomValue>; idPrefix: string;
}) {
  return fields.map((f) => {
    const id = `${idPrefix}-custom-${f.key}`;
    const onChange = () => touched.add(f.key);
    const v = values?.[f.key];
    if (f.type === 'checkbox') {
      return (
        <label key={f.key} htmlFor={id} className="flex items-center gap-2 self-end pb-2 text-sm font-medium">
          <input id={id} name={name(f.key)} type="checkbox" defaultChecked={v === true} onChange={onChange} className="size-4 rounded-sm border-input accent-primary" />
          {f.label}
        </label>
      );
    }
    if (f.type === 'select') {
      // A stored value whose option was removed stays shown, so saving the form does not clear it.
      const options = typeof v === 'string' && v && !f.options.includes(v) ? [...f.options, v] : f.options;
      return (
        <Field key={f.key} label={f.label} htmlFor={id}>
          <NativeSelect id={id} name={name(f.key)} defaultValue={typeof v === 'string' ? v : ''} onChange={onChange}>
            <option value="">Not set</option>
            {options.map((o) => <option key={o} value={o}>{o}</option>)}
          </NativeSelect>
        </Field>
      );
    }
    return (
      <Field key={f.key} label={f.label} htmlFor={id}>
        <Input id={id} name={name(f.key)} autoComplete="off" defaultValue={v === undefined ? '' : String(v)} onChange={onChange}
          // A number is typed as text: a number input reports half-typed input such as "1e" as empty, which would clear the value.
          type={f.type === 'date' ? 'date' : 'text'} inputMode={f.type === 'number' ? 'decimal' : undefined}
          maxLength={f.type === 'text' ? 1000 : 40} />
      </Field>
    );
  });
}

/**
 * The custom values to send: only fields the person edited, and of those only
 * values that differ from what is stored. What a browser input cannot show
 * as stored (a stripped newline, an out-of-range date) is never re-sent, and
 * neither is a field archived meanwhile. An emptied value is sent as null,
 * which clears it. Undefined when nothing changed.
 */
export function readCustom(form: FormData, fields: CustomField[], touched: Set<string>, stored: Record<string, CustomValue> = {}) {
  const out: Record<string, CustomValue | null> = {};
  for (const f of fields) {
    if (!touched.has(f.key)) continue;
    const raw = form.get(name(f.key));
    const before = stored[f.key];
    let next: CustomValue | null;
    if (f.type === 'checkbox') next = raw !== null;
    else {
      // Untouched input equals what the form was filled with: never re-sent, so stored text is not trimmed or cleared.
      if (String(raw ?? '') === (before === undefined ? '' : String(before))) continue;
      const text = String(raw ?? '').trim();
      // An unparsable number goes as typed, so the server's message says what is wrong.
      next = text === '' ? null : f.type === 'number' && Number.isFinite(Number(text)) ? Number(text) : text;
    }
    const same = f.type === 'checkbox' ? next === (before === true) : next === (before ?? null);
    if (!same) out[f.key] = next;
  }
  return Object.keys(out).length ? out : undefined;
}

/** A custom value as a CSV cell: ticks as Yes or No, which the importer reads back. */
export const customCell = (f: CustomField, v: CustomValue | undefined) =>
  v === undefined ? '' : f.type === 'checkbox' ? (v ? 'Yes' : 'No') : String(v);

export interface CustomFilterValue { field: string; value: string }

/**
 * Pick one custom field and a value to filter a list by. Typed values wait for a
 * pause in typing. Hidden when the record type has no custom fields.
 */
export function CustomFilter({ entity, onChange }: { entity: CustomEntity; onChange: (f: CustomFilterValue | null) => void }) {
  const { fields } = useCustomFields(entity);
  const [key, setKey] = useState('');
  const [draft, setDraft] = useState('');
  const type = fields.find((f) => f.key === key)?.type;
  useEffect(() => {
    const value = draft.trim();
    const t = setTimeout(() => onChange(type && value ? { field: key, value } : null), type === 'text' || type === 'number' ? 250 : 0);
    return () => clearTimeout(t);
  }, [key, type, draft, onChange]);
  if (!fields.length) return null;
  const field = fields.find((f) => f.key === key);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <NativeSelect aria-label="Filter by custom field" className="h-8 w-auto" value={key}
        onChange={(e) => { setKey(e.target.value); setDraft(''); }}>
        <option value="">Any custom field</option>
        {fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
      </NativeSelect>
      {field && (field.type === 'select' || field.type === 'checkbox'
        ? (
          <NativeSelect aria-label={`${field.label} value`} className="h-8 w-auto" value={draft} onChange={(e) => setDraft(e.target.value)}>
            <option value="">Any</option>
            {field.type === 'checkbox'
              ? <><option value="true">Ticked</option><option value="false">Not ticked</option></>
              : field.options.map((o) => <option key={o} value={o}>{o}</option>)}
          </NativeSelect>
        )
        : (
          <Input aria-label={`${field.label} value`} className="h-8 w-48" value={draft} onChange={(e) => setDraft(e.target.value)}
            type={field.type === 'date' ? 'date' : 'text'} inputMode={field.type === 'number' ? 'decimal' : undefined}
            placeholder={field.type === 'text' ? 'Starts with…' : undefined} maxLength={200} />
        ))}
    </div>
  );
}

/**
 * Passes a list page through only if the API applied the custom filter asked for: an
 * older API ignores it, and its unfiltered page must never be shown or exported as filtered.
 */
export const checkFilter = (params: URLSearchParams) => <P extends { filter?: CustomFilterApplied }>(page: P): P => {
  const field = params.get('field');
  if (field !== null && (page.filter?.field !== field || page.filter.value !== params.get('value'))) {
    throw new ApiFailure(502, 'filter_not_applied', 'The server did not apply the custom field filter. Try again in a few minutes');
  }
  return page;
};
