'use client';

import { useEffect, useRef, useState } from 'react';
import type { CustomEntity, CustomField, CustomValue } from '@c2b/schemas';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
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
 * failed: the form still works), and the keys the person has edited.
 */
export function useCustomFields(entity: CustomEntity): { fields: CustomField[]; touched: Set<string> } {
  const touched = useRef(new Set<string>()).current;
  const { me } = useSession();
  const scope = `${me.user.id}:${me.workspace.id}`;
  const [fields, setFields] = useState<CustomField[]>([]);
  useEffect(() => {
    let here = true;
    setFields([]);
    fetchFields(scope, entity).then((all) => { if (here) setFields(all.filter((f) => !f.archived)); }, () => {});
    return () => { here = false; };
  }, [scope, entity]);
  return { fields, touched };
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
