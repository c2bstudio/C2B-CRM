'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowLeft, ArrowUp, Trash2 } from 'lucide-react';
import { FORM_CHOICE_TARGETS, FORM_TARGETS, updateFormInput, type CustomField, type Form, type FormField } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api } from '@/lib/api';
import { errorMessage, SavedNote, useDirtyGuard } from '@/lib/save';
import { useSession } from '@/lib/session';
import { PutOnSite } from '../../put-on-site';
import { LoadingLines } from '../../../loading-parts';

export default function FormPage() {
  const { me } = useSession();
  const { id } = useParams<{ id: string }>();
  return <FormView key={`${me.workspace.id}/${id}`} id={id} canManage={me.role === 'owner' || me.role === 'admin'} />;
}

function FormView({ id, canManage }: { id: string; canManage: boolean }) {
  const [form, setForm] = useState<Form | null>(null);
  const [custom, setCustom] = useState<CustomField[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    Promise.all([api<Form>(`/v1/forms/${encodeURIComponent(id)}`), api<CustomField[]>('/v1/custom-fields?entity=lead')]).then(
      ([f, c]) => { if (live) { setForm(f); setCustom(c); } }, (err) => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, [id]);
  return (
    <div className="grid gap-6">
      <Link href="/settings/forms" className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Forms</Link>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {!form && !error && <LoadingLines />}
      {form && <Builder form={form} custom={custom} canManage={canManage} onSaved={setForm} />}
    </div>
  );
}

/** A field as typed: its choices are one per line. */
type Row = Omit<FormField, 'options'> & { options: string };
const toRow = (f: FormField): Row => ({ ...f, options: (f.options ?? []).join('\n') });
const toField = ({ options, ...r }: Row): FormField => {
  const list = [...new Set(options.split('\n').map((o) => o.trim()).filter(Boolean))];
  return { ...r, ...(list.length > 0 && { options: list }) };
};

function Builder({ form, custom, canManage, onSaved }: { form: Form; custom: CustomField[]; canManage: boolean; onSaved: (f: Form) => void }) {
  const [name, setName] = useState(form.name);
  const [rows, setRows] = useState(() => form.fields.map(toRow));
  const [buttonLabel, setButtonLabel] = useState(form.buttonLabel);
  const [thankYou, setThankYou] = useState(form.thankYou);
  const [redirectUrl, setRedirectUrl] = useState(form.redirectUrl ?? '');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const { touch, clean } = useDirtyGuard(() => {});
  const locked = busy || !canManage;

  const change = <T,>(set: (v: T) => void) => (v: T) => { set(v); setDirty(true); setSaved(false); touch(); };
  const setRow = (n: number, part: Partial<Row>) => change(setRows)(rows.map((r, i) => (i === n ? { ...r, ...part } : r)));
  const move = (n: number, by: number) => {
    const next = [...rows];
    next.splice(n + by, 0, ...next.splice(n, 1));
    change(setRows)(next);
  };
  const names: Record<string, string> = {
    ...Object.fromEntries(Object.entries(FORM_TARGETS).map(([t, v]) => [t, v.label])),
    ...Object.fromEntries(custom.map((c) => [`custom:${c.key}`, c.archived ? `${c.label} (archived, not shown)` : c.label])),
  };
  const unused = [...Object.keys(FORM_TARGETS), ...custom.filter((c) => !c.archived).map((c) => `custom:${c.key}`)].filter((t) => !rows.some((r) => r.target === t));

  async function send(body: object, settled: () => void) {
    if (busy) return;
    const parsed = updateFormInput.safeParse({ expectedRevision: form.revision, ...body });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the form');
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      onSaved(await api<Form>(`/v1/forms/${form.id}`, { method: 'PATCH', body: parsed.data }));
      settled();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  function save(e: FormEvent) {
    e.preventDefault();
    void send({ name, fields: rows.map(toField), buttonLabel, thankYou, redirectUrl }, () => { setDirty(false); clean(); setSaved(true); });
  }
  const archive = () => {
    if (!form.archived && !confirm('Archive this form? Pages that show it will say it is closed.')) return;
    void send({ archived: !form.archived }, () => {});
  };

  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2"><h1 className="min-w-0 text-2xl font-semibold break-words">{form.name}</h1>{form.archived && <Badge variant="outline">Archived</Badge>}</div>
        {canManage && <Button variant="outline" disabled={busy} onClick={archive}>{form.archived ? 'Open again' : 'Archive'}</Button>}
      </header>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!form.archived && <PutOnSite what="form" name={form.name} link={`/f/${form.id}`} code={`data-form="${form.id}"`} />}
      <form onSubmit={save} noValidate className="grid gap-6">
        <Card>
          <CardHeader><CardTitle className="text-base">Questions</CardTitle><CardDescription>Each answer is kept in the lead field it is for.</CardDescription></CardHeader>
          <CardContent className="grid gap-3">
            <ol className="grid gap-3">
              {rows.map((r, n) => {
                const what = names[r.target] ?? 'Unknown field';
                return (
                  <li key={r.target} className="grid gap-3 rounded-md border p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-sm text-muted-foreground">{what}</span>
                      {canManage && (
                        <span className="flex shrink-0">
                          <Button type="button" variant="ghost" size="icon" aria-label={`Move ${what} up`} disabled={locked || n === 0} onClick={() => move(n, -1)}><ArrowUp /></Button>
                          <Button type="button" variant="ghost" size="icon" aria-label={`Move ${what} down`} disabled={locked || n === rows.length - 1} onClick={() => move(n, 1)}><ArrowDown /></Button>
                          <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${what}`} disabled={locked || r.target === 'name'} onClick={() => change(setRows)(rows.filter((_, i) => i !== n))}><Trash2 /></Button>
                        </span>
                      )}
                    </div>
                    <div className="grid items-center gap-3 sm:grid-cols-[1fr_auto]">
                      <Input aria-label={`Label for ${what}`} value={r.label} maxLength={120} disabled={locked} onChange={(e) => setRow(n, { label: e.target.value })} />
                      <label className="flex items-center gap-2 text-sm">
                        <input type="checkbox" className="size-4" checked={r.required} disabled={locked || r.target === 'name'} onChange={(e) => setRow(n, { required: e.target.checked })} /> Required
                      </label>
                    </div>
                    {FORM_CHOICE_TARGETS.includes(r.target) && (
                      <Field label="Choices, one per line" htmlFor={`o-${r.target}`} hint="Left empty, visitors type their own answer.">
                        <Textarea id={`o-${r.target}`} rows={3} value={r.options} disabled={locked} onChange={(e) => setRow(n, { options: e.target.value })} />
                      </Field>
                    )}
                  </li>
                );
              })}
            </ol>
            {canManage && unused.length > 0 && rows.length < 30 && (
              <NativeSelect aria-label="Add a question" value="" disabled={locked}
                onChange={(e) => { const t = e.target.value; if (t) change(setRows)([...rows, { target: t, label: names[t] ?? '', required: false, options: '' }]); }}>
                <option value="">Add a question…</option>
                {unused.map((t) => <option key={t} value={t}>{names[t]}</option>)}
              </NativeSelect>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Wording</CardTitle></CardHeader>
          <CardContent className="grid gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Form name" htmlFor="form-name"><Input id="form-name" value={name} maxLength={100} disabled={locked} onChange={(e) => change(setName)(e.target.value)} /></Field>
              <Field label="Button" htmlFor="form-button"><Input id="form-button" value={buttonLabel} maxLength={40} disabled={locked} onChange={(e) => change(setButtonLabel)(e.target.value)} /></Field>
            </div>
            <Field label="After sending, say" htmlFor="form-thanks"><Textarea id="form-thanks" rows={2} value={thankYou} maxLength={500} disabled={locked} onChange={(e) => change(setThankYou)(e.target.value)} /></Field>
            <Field label="Or go to a page (optional)" htmlFor="form-redirect"><Input id="form-redirect" type="url" inputMode="url" placeholder="https://" value={redirectUrl} maxLength={500} disabled={locked} onChange={(e) => change(setRedirectUrl)(e.target.value)} /></Field>
          </CardContent>
        </Card>
        {canManage && <div className="flex items-center justify-end gap-3"><SavedNote show={saved} /><Button type="submit" disabled={busy || !dirty}>{busy ? 'Saving…' : 'Save form'}</Button></div>}
      </form>
    </>
  );
}
