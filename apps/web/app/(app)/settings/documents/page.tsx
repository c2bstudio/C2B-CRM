'use client';

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { ImagePlus, X } from 'lucide-react';
import { CONTRACT_STARTER, MAX_CONTRACT, DOCUMENT_TEMPLATES, documentSettingsInput, quoteTotals, type BusinessProfile, type DocumentSettings, type DocumentTemplate, type PrintDocument } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api } from '@/lib/api';
import { toLogo } from '@/lib/logo';
import { errorMessage, SavedNote, useSave, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { DocumentView } from '../../../document-view';
import { TEMPLATE_NAME } from '../../document-card';
import { LoadingLines } from '../../loading-parts';

const ABOUT: Record<DocumentTemplate, string> = {
  classic: 'Plain lines, easy to read.', modern: 'A band of your colour at the top.', minimal: 'Hardly any lines, plenty of space.',
  bold: 'Big title, strong colour.', compact: 'Small text, for long lists.', detailed: 'Boxes, row numbers and tax for every line.',
};

/** Settings › Documents: everyone sees it; owners and admins change it. */
export default function DocumentSettingsPage() {
  const { me } = useSession();
  return <Documents key={me.workspace.id} canManage={me.role === 'owner' || me.role === 'admin'} />;
}

function Documents({ canManage }: { canManage: boolean }) {
  const [data, setData] = useState<{ settings: DocumentSettings; business: BusinessProfile } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  /** Bumped by every load and save; older answers are dropped. */
  const gen = useRef(0);
  const load = useCallback(async () => {
    const g = ++gen.current;
    setError(null);
    try {
      const [settings, business] = await Promise.all([api<DocumentSettings>('/v1/document-settings'), api<BusinessProfile>('/v1/business')]);
      if (g !== gen.current) return;
      setData({ settings, business });
      setVersion((v) => v + 1);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Documents</h1>
        <p className="text-sm text-muted-foreground">How your proposals and invoices look, and what they always say.</p>
      </header>
      {error && <div role="alert" className="grid gap-2 text-sm text-destructive">{error}<Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Try again</Button></div>}
      {!data && !error && <LoadingLines />}
      {data && <Editor key={version} {...data} canManage={canManage} reload={() => void load()} onSaved={(settings) => { gen.current++; setData((d) => d && { ...d, settings }); }} />}
    </div>
  );
}

const ITEMS = [
  { description: 'Website design', qty: 1, unitPaise: 45_000_00, taxRateBp: 1800, hsn: '998314' },
  { description: 'Photos for five pages', qty: 5, unitPaise: 1_500_00, taxRateBp: 1800, hsn: '998383' },
  { description: 'Printed brochures', qty: 200, unitPaise: 18_50, taxRateBp: 500, hsn: '4911' },
];

function Editor({ settings, business, canManage, reload, onSaved }: { settings: DocumentSettings; business: BusinessProfile; canManage: boolean; reload: () => void; onSaved: (s: DocumentSettings) => void }) {
  const { error, busy, done, run } = useSave(documentSettingsInput);
  const start = { template: settings.template, color: settings.color, logo: settings.logo, invoiceTerms: settings.invoiceTerms ?? '', proposalTerms: settings.proposalTerms ?? '', bankDetails: settings.bankDetails ?? '', contractText: settings.contractText ?? CONTRACT_STARTER };
  const [v, setV] = useState(start);
  const [logoError, setLogoError] = useState<string | null>(null);
  const [kind, setKind] = useState<PrintDocument['kind']>('invoice');
  const picker = useRef<HTMLInputElement>(null);
  const set = (part: Partial<typeof v>) => setV((x) => ({ ...x, ...part }));
  const dirty = JSON.stringify(v) !== JSON.stringify(start);
  useUnloadWarning(dirty);
  /** A logo is being made: saving waits, so its answer does not replace the new logo. */
  const [reading, setReading] = useState(false);
  const off = busy || reading || !canManage;

  async function pick(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setLogoError(null);
    setReading(true);
    try { set({ logo: await toLogo(file) }); } catch (err) { setLogoError((err as Error).message); } finally { setReading(false); }
  }
  function save(e: FormEvent) {
    e.preventDefault();
    // Our own wording is not stored, so a later improvement reaches those who kept it.
    void run({ ...v, contractText: v.contractText.trim() === CONTRACT_STARTER ? null : v.contractText, expectedRevision: settings.revision }, async (data) => {
      const saved = await api<DocumentSettings>('/v1/document-settings', { method: 'PUT', body: data });
      setV({ template: saved.template, color: saved.color, logo: saved.logo, invoiceTerms: saved.invoiceTerms ?? '', proposalTerms: saved.proposalTerms ?? '', bankDetails: saved.bankDetails ?? '', contractText: saved.contractText ?? CONTRACT_STARTER });
      onSaved(saved);
    });
  }

  const { lines: _lines, ...totals } = quoteTotals(ITEMS);
  const seller = { name: business.legalName || business.name, contact: null, gstin: business.gstin, address: business.address as Record<string, string>, email: business.email, phone: business.phone, state: business.gstin?.slice(0, 2) ?? null };
  const sample: PrintDocument = {
    kind, number: kind === 'invoice' ? 'INV/26-27/0042' : 'P-0042', title: 'New website', status: 'sent', currency: 'INR', items: ITEMS, ...totals,
    date: '2026-07-01', until: '2026-07-31', seller,
    buyer: { name: 'Lotus Dental Care', contact: 'Asha Rao', gstin: null, address: { line1: '14 Lake Road', city: 'Chennai', postalCode: '600034', state: 'Tamil Nadu' }, email: 'asha@example.com', phone: null, state: '33' },
    placeOfSupply: '33', terms: (kind === 'invoice' ? v.invoiceTerms : v.proposalTerms).trim() || null, bank: kind === 'invoice' ? v.bankDetails.trim() || null : null,
    paidPaise: 0, payUrl: null, template: v.template, color: v.color, logo: v.logo,
  };

  return (
    <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[24rem_minmax(0,1fr)]">
      <form method="post" noValidate onSubmit={save} className="grid gap-6">
        <Card>
          <CardHeader><CardTitle className="text-base">Look</CardTitle><CardDescription>Changes every proposal and invoice, also ones already sent.</CardDescription></CardHeader>
          <CardContent className="grid gap-4">
            <Field label="Layout" htmlFor="doc-template">
              <NativeSelect id="doc-template" value={v.template} disabled={off} onChange={(e) => set({ template: e.target.value as DocumentTemplate })}>
                {DOCUMENT_TEMPLATES.map((t) => <option key={t} value={t}>{TEMPLATE_NAME[t]}</option>)}
              </NativeSelect>
            </Field>
            <p className="text-sm text-muted-foreground">{ABOUT[v.template]}</p>
            <Field label="Your colour" htmlFor="doc-color"><Input id="doc-color" type="color" className="h-9 w-20 p-1" value={v.color} disabled={off} onChange={(e) => set({ color: e.target.value })} /></Field>
            <div className="grid gap-2">
              <p className="text-sm font-medium">Logo</p>
              {v.logo && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={v.logo} alt="Your logo" className="max-h-16 max-w-56 rounded-md border bg-white object-contain object-left p-1" />
              )}
              {canManage && (
                <div className="flex flex-wrap gap-2">
                  <input ref={picker} type="file" accept="image/png,image/jpeg,image/webp" className="sr-only" tabIndex={-1} aria-hidden onChange={(e) => void pick(e)} />
                  <Button type="button" variant="outline" size="sm" disabled={off} onClick={() => picker.current?.click()}><ImagePlus /> {v.logo ? 'Change' : 'Add a logo'}</Button>
                  {v.logo && <Button type="button" variant="ghost" size="sm" disabled={off} onClick={() => set({ logo: null })}><X /> Remove</Button>}
                </div>
              )}
              {logoError && <p role="alert" className="text-sm text-destructive">{logoError}</p>}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Words</CardTitle><CardDescription>A document keeps these from the day it is issued or sent. Changes are for the next ones.</CardDescription></CardHeader>
          <CardContent className="grid gap-4">
            <Field label="Bank details, on invoices" htmlFor="doc-bank"><Textarea id="doc-bank" rows={4} maxLength={1000} value={v.bankDetails} disabled={off} onChange={(e) => set({ bankDetails: e.target.value })} /></Field>
            <Field label="Terms, on invoices" htmlFor="doc-invoice-terms"><Textarea id="doc-invoice-terms" rows={4} maxLength={5000} value={v.invoiceTerms} disabled={off} onChange={(e) => set({ invoiceTerms: e.target.value })} /></Field>
            <Field label="Terms, on proposals" htmlFor="doc-proposal-terms"><Textarea id="doc-proposal-terms" rows={4} maxLength={5000} value={v.proposalTerms} disabled={off} onChange={(e) => set({ proposalTerms: e.target.value })} /></Field>
            <Field label="Starting text, for contracts" htmlFor="doc-contract" hint="Each new contract fills in {{business}}, {{client}}, {{title}}, {{work}}, {{total}} and {{date}}."><Textarea id="doc-contract" rows={12} maxLength={MAX_CONTRACT} value={v.contractText} disabled={off} onChange={(e) => set({ contractText: e.target.value })} /></Field>
            <p className="text-sm text-muted-foreground">Our starting text is a plain example, not legal advice. Ask a lawyer to check your wording before you use it.</p>
            {canManage && v.contractText !== CONTRACT_STARTER && <Button type="button" variant="outline" size="sm" className="w-fit" disabled={off} onClick={() => { if (confirm('Replace your contract text with the example?')) set({ contractText: CONTRACT_STARTER }); }}>Use the example text</Button>}
          </CardContent>
        </Card>
        {error && <div role="alert" className="grid gap-2 text-sm text-destructive">{error}{error.includes('Reload') && <Button type="button" size="sm" variant="outline" className="w-fit" onClick={reload}>Load the latest</Button>}</div>}
        {canManage && <div className="flex items-center justify-end gap-3"><SavedNote show={done && !dirty} /><Button type="submit" disabled={off || !dirty}>{busy ? 'Saving…' : 'Save'}</Button></div>}
      </form>
      <section aria-label="Example" className="grid min-w-0 grid-cols-1 gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold">Example</h2>
          <NativeSelect aria-label="Show an example of" value={kind} onChange={(e) => setKind(e.target.value as PrintDocument['kind'])} className="w-auto"><option value="invoice">An invoice</option><option value="quote">A proposal</option></NativeSelect>
        </div>
        <div className="overflow-hidden rounded-lg border"><DocumentView doc={sample} /></div>
      </section>
    </div>
  );
}
