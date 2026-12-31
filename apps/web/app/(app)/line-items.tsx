'use client';

import { useMemo, type Dispatch, type SetStateAction } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { GST_RATES_BP, quoteItem, quoteTotals, type QuoteItem } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { formatMoney, parseMoney } from '@/lib/money';
import { uuidv7 } from '@/lib/uuid';

// Priced items, shared by proposals and invoices: the same item rules and totals as the API.

/** A line as typed: text until saved, so half-typed numbers are not lost. */
export interface Row { key: string; description: string; qty: string; price: string; hsn: string; taxRateBp: number }
export const toRow = (i: QuoteItem): Row => ({ key: uuidv7(), description: i.description, qty: String(i.qty), price: (i.unitPaise / 100).toFixed(2), hsn: i.hsn ?? '', taxRateBp: i.taxRateBp });
export const emptyRow = (): Row => ({ key: uuidv7(), description: '', qty: '1', price: '', hsn: '', taxRateBp: 1800 });
/** Nothing typed yet. */
export const isBlank = (r: Row): boolean => !(r.description.trim() || r.price.trim() || r.hsn.trim());
export const startRows = (items: readonly QuoteItem[]): Row[] => (items.length ? items.map(toRow) : [emptyRow()]);

/** The row as an item, or null while it is not a valid one (the same check the API makes). */
function toItem(r: Row): QuoteItem | null {
  const unitPaise = parseMoney(r.price);
  if (unitPaise === null) return null;
  const parsed = quoteItem.safeParse({ description: r.description, qty: Number(r.qty), unitPaise, taxRateBp: r.taxRateBp, hsn: r.hsn.trim() || undefined });
  return parsed.success ? parsed.data : null;
}

/**
 * The items to save: blank rows are dropped, and a row that is filled in but
 * not valid stops the save with a message naming it.
 */
export function rowsToItems(rows: readonly Row[]): { items: QuoteItem[]; error: null } | { items: null; error: string } {
  const filled = rows.filter((r) => !isBlank(r));
  const items = filled.map(toItem);
  const bad = items.findIndex((i) => i === null);
  if (bad >= 0) {
    return { items: null, error: `Item ${rows.indexOf(filled[bad]!) + 1} needs a description, a quantity from 0.01 (2 decimals at most) and a price like 1499.50. An HSN or SAC code has 4, 6 or 8 digits.` };
  }
  return { items: items as QuoteItem[], error: null };
}

/** Totals for what is typed so far; rows that are not valid yet count as zero. */
export const usePreview = (rows: readonly Row[]) =>
  useMemo(() => quoteTotals(rows.map(toItem).map((i) => i ?? { description: '', qty: 0, unitPaise: 0, taxRateBp: 0 })), [rows]);

export function Totals({ subtotal, tax, total, currency }: { subtotal: number; tax: number; total: number; currency: string }) {
  return (
    <dl className="ml-auto grid w-full max-w-xs gap-1 text-sm">
      <div className="flex justify-between"><dt className="text-muted-foreground">Subtotal</dt><dd className="tabular-nums">{formatMoney(subtotal, currency)}</dd></div>
      <div className="flex justify-between"><dt className="text-muted-foreground">Tax</dt><dd className="tabular-nums">{formatMoney(tax, currency)}</dd></div>
      <div className="flex justify-between border-t pt-1 text-base font-semibold"><dt>Total</dt><dd className="tabular-nums">{formatMoney(total, currency)}</dd></div>
    </dl>
  );
}

/** Stored items, read only, with their totals. Put it inside an `@container`. */
export function ItemsTable({ items, currency, subtotalPaise, taxPaise, totalPaise }: {
  items: readonly QuoteItem[]; currency: string; subtotalPaise: number; taxPaise: number; totalPaise: number;
}) {
  const { lines } = quoteTotals(items);
  return (
    <>
      {items.length === 0
        ? <p className="text-sm text-muted-foreground">No items.</p>
        : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Item</TableHead>
                <TableHead className="text-right">Qty</TableHead>
                <TableHead className="hidden text-right @lg:table-cell">Price</TableHead>
                <TableHead className="hidden text-right @lg:table-cell">Tax</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((i, n) => (
                <TableRow key={n}>
                  <TableCell className="whitespace-normal">{i.description}{i.hsn && <span className="block text-xs text-muted-foreground">HSN/SAC {i.hsn}</span>}</TableCell>
                  <TableCell className="text-right tabular-nums">{i.qty}</TableCell>
                  <TableCell className="hidden text-right tabular-nums @lg:table-cell">{formatMoney(i.unitPaise, currency)}</TableCell>
                  <TableCell className="hidden text-right tabular-nums @lg:table-cell">{i.taxRateBp / 100}%</TableCell>
                  <TableCell className="text-right tabular-nums">{formatMoney(lines[n]!.amountPaise, currency)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      <Totals subtotal={subtotalPaise} tax={taxPaise} total={totalPaise} currency={currency} />
    </>
  );
}

/** Editable item rows. Rows lay out by the form's width (a container query), not the window's. */
export function ItemRows({ rows, setRows, currency, disabled, onDirty }: {
  rows: Row[]; setRows: Dispatch<SetStateAction<Row[]>>; currency: string; disabled: boolean; onDirty: () => void;
}) {
  const preview = usePreview(rows);
  const setRow = (key: string, patch: Partial<Row>) => { setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r))); onDirty(); };
  return (
    <>
      <fieldset disabled={disabled} className="@container grid gap-2">
        <legend className="mb-2 text-sm font-medium">Items</legend>
        <div className="hidden grid-cols-[1fr_5.5rem_4.5rem_7rem_6rem_6.5rem_2rem] gap-2 px-1 text-xs text-muted-foreground @2xl:grid">
          <span>Description</span><span>HSN/SAC</span><span>Qty</span><span>Price</span><span>Tax</span><span className="text-right">Amount</span><span />
        </div>
        {rows.map((r, n) => (
          <div key={r.key} className="grid grid-cols-[4.5rem_minmax(0,1fr)_5.5rem_2.25rem] items-center gap-2 rounded-md border p-2 @2xl:grid-cols-[minmax(0,1fr)_5.5rem_4.5rem_7rem_6rem_6.5rem_2rem] @2xl:border-0 @2xl:p-0">
            <Input aria-label={`Item ${n + 1} description`} className="col-span-4 @2xl:col-span-1" value={r.description}
              onChange={(e) => setRow(r.key, { description: e.target.value })} placeholder="What you will deliver" />
            <Input aria-label={`Item ${n + 1} HSN or SAC code (optional)`} className="col-span-4 @2xl:col-span-1" inputMode="numeric" maxLength={8} value={r.hsn}
              onChange={(e) => setRow(r.key, { hsn: e.target.value })} placeholder="HSN/SAC" />
            <Input aria-label={`Item ${n + 1} quantity`} inputMode="decimal" value={r.qty} onChange={(e) => setRow(r.key, { qty: e.target.value })} />
            <Input aria-label={`Item ${n + 1} price`} inputMode="decimal" value={r.price} onChange={(e) => setRow(r.key, { price: e.target.value })} placeholder="0.00" />
            <NativeSelect aria-label={`Item ${n + 1} tax`} value={r.taxRateBp} onChange={(e) => setRow(r.key, { taxRateBp: Number(e.target.value) })}>
              {[...new Set([...GST_RATES_BP, r.taxRateBp])].map((bp) => <option key={bp} value={bp}>{bp / 100}%</option>)}
            </NativeSelect>
            <span className="order-last col-span-4 text-right text-sm tabular-nums @2xl:order-none @2xl:col-span-1">{formatMoney(preview.lines[n]!.amountPaise, currency)}</span>
            <Button type="button" variant="ghost" size="icon" aria-label={`Remove item ${n + 1}`}
              onClick={() => { setRows((rs) => (rs.length > 1 ? rs.filter((x) => x.key !== r.key) : [emptyRow()])); onDirty(); }}>
              <Trash2 />
            </Button>
          </div>
        ))}
        <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => setRows((rs) => [...rs, emptyRow()])}>
          <Plus /> Add item
        </Button>
      </fieldset>
      <Totals subtotal={preview.subtotalPaise} tax={preview.taxPaise} total={preview.totalPaise} currency={currency} />
    </>
  );
}
