'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Download } from 'lucide-react';
import { reportQuery, type Reports } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api } from '@/lib/api';
import { downloadCsv, toCsv } from '@/lib/csv';
import { formatMoney } from '@/lib/money';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';

const pad = (n: number) => String(n).padStart(2, '0');
const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** India's financial year starts in April. */
function ranges(now: Date) {
  const y = now.getFullYear();
  const m = now.getMonth();
  const fy = m >= 3 ? y : y - 1;
  return {
    fy: ['This financial year', day(new Date(fy, 3, 1)), day(new Date(fy + 1, 2, 31))],
    lastFy: ['Last financial year', day(new Date(fy - 1, 3, 1)), day(new Date(fy, 2, 31))],
    month: ['This month', day(new Date(y, m, 1)), day(new Date(y, m + 1, 0))],
    lastMonth: ['Last month', day(new Date(y, m - 1, 1)), day(new Date(y, m, 0))],
    days90: ['Last 90 days', day(new Date(y, m, now.getDate() - 89)), day(now)],
  } as const;
}
const percent = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : '');
const monthName = (m: string) => new Date(`${m}-01T00:00:00`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

export default function ReportsPage() {
  const { me } = useSession();
  return <ReportsView key={me.workspace.id} canExport={me.role === 'owner' || me.role === 'admin'} />;
}

function ReportsView({ canExport }: { canExport: boolean }) {
  const [presets] = useState(() => ranges(new Date()));
  const [preset, setPreset] = useState<string>('fy');
  const [from, setFrom] = useState<string>(presets.fy[1]);
  const [to, setTo] = useState<string>(presets.fy[2]);
  const [attempt, setAttempt] = useState(0);
  const asked = `${from}/${to}/${attempt}`;
  /** The answer and the question it belongs to, so an old one is never shown as the new. */
  const [state, setState] = useState<{ asked: string; data: Reports | null; error: string | null }>({ asked: '', data: null, error: null });
  const checked = reportQuery.safeParse({ from, to });
  const problem = checked.success ? null : checked.error.issues[0]?.message ?? 'Check the dates';

  useEffect(() => {
    if (problem) return;
    let live = true;
    api<Reports>(`/v1/reports?${new URLSearchParams({ from, to })}`).then(
      (data) => { if (live) setState({ asked, data, error: null }); }, (err) => { if (live) setState({ asked, data: null, error: errorMessage(err) }); });
    return () => { live = false; };
  }, [from, to, asked, problem]);

  const now = state.asked === asked && !problem ? state : null;
  const data = now?.data;
  const money = (paise: number, currency: string) => ({ text: formatMoney(paise, currency), csv: (paise / 100).toFixed(2) });

  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Reports</h1>
        <p className="text-sm text-muted-foreground">Numbers can be up to a minute old.</p>
      </header>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Period" htmlFor="r-period">
          <NativeSelect id="r-period" value={preset} onChange={(e) => {
            const p = e.target.value;
            setPreset(p);
            if (p in presets) { const [, a, b] = presets[p as keyof typeof presets]; setFrom(a); setTo(b); }
          }}>
            {Object.entries(presets).map(([k, [label]]) => <option key={k} value={k}>{label}</option>)}
            <option value="custom">Other dates</option>
          </NativeSelect>
        </Field>
        <Field label="From" htmlFor="r-from"><Input id="r-from" type="date" value={from} onChange={(e) => { setFrom(e.target.value); setPreset('custom'); }} /></Field>
        <Field label="To" htmlFor="r-to"><Input id="r-to" type="date" value={to} onChange={(e) => { setTo(e.target.value); setPreset('custom'); }} /></Field>
      </div>
      {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
      {now?.error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{now.error} <Button variant="outline" size="sm" onClick={() => setAttempt((a) => a + 1)}>Try again</Button></div>}
      {!now && !problem && <p role="status" className="text-sm text-muted-foreground">Loading reports…</p>}
      {data && (
        <>
          <Report title="Revenue by month" text="Invoices issued in this period, without void ones." file={`revenue-${from}-to-${to}`} canExport={canExport} empty="No invoices were issued in this period."
            head={['Month', 'Currency', 'Invoices', 'Taxable value', 'GST', 'Total', 'Paid']}
            rows={data.revenue.map((r) => [{ text: monthName(r.month), csv: r.month }, r.currency, r.invoices, money(r.taxablePaise, r.currency), money(r.taxPaise, r.currency), money(r.totalPaise, r.currency), money(r.paidPaise, r.currency)])} />
          <Report title="What clients owe you" text="Every unpaid invoice as of today, by days past its due date." file="receivables" canExport={canExport} empty="Nobody owes you anything."
            head={['Currency', 'Invoices', 'Not due yet', '1 to 30 days', '31 to 60', '61 to 90', 'Over 90', 'Total']}
            rows={data.receivables.map((r) => [r.currency, r.invoices, ...[r.notDuePaise, r.days30Paise, r.days60Paise, r.days90Paise, r.olderPaise, r.totalPaise].map((p) => money(p, r.currency))])} />
          <Report title="Sales by owner" text="Deals won in this period." file={`sales-by-owner-${from}-to-${to}`} canExport={canExport} empty="No deals were won in this period."
            head={['Owner', 'Currency', 'Deals won', 'Value']}
            rows={data.owners.map((r) => [r.owner ?? 'No owner', r.currency, r.deals, money(r.valuePaise, r.currency)])} />
          <Report title="Where leads come from" text="Leads that came in during this period, and how many are contacts now." file={`lead-sources-${from}-to-${to}`} canExport={canExport} empty="No leads came in during this period."
            head={['Source', 'Leads', 'Converted', 'Rate']}
            rows={data.sources.map((r) => [r.source ?? 'Not recorded', r.leads, r.converted, percent(r.converted, r.leads)])} />
        </>
      )}
    </div>
  );
}

/** Shown one way, exported another: plain numbers for a spreadsheet. */
type Cell = string | number | { text: string; csv: string };
const isText = (c: Cell | undefined) => typeof c === 'string' && !c.endsWith('%');

function Report({ title, text, file, head, rows, empty, canExport }: {
  title: string; text: ReactNode; file: string; head: string[]; rows: Cell[][]; empty: string; canExport: boolean;
}) {
  const left = (n: number) => n === 0 || isText(rows[0]?.[n]);
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="grid gap-1"><CardTitle>{title}</CardTitle><CardDescription>{text}</CardDescription></div>
          {canExport && rows.length > 0 && (
            <Button variant="outline" size="sm" aria-label={`Export ${title}`}
              onClick={() => downloadCsv(`${file}.csv`, toCsv([head, ...rows.map((r) => r.map((c) => (typeof c === 'object' ? c.csv : String(c))))]))}><Download /> Export</Button>
          )}
        </div>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? <p className="text-sm text-muted-foreground">{empty}</p> : (
          <Table>
            <TableHeader><TableRow>{head.map((h, n) => <TableHead key={h} className={left(n) ? undefined : 'text-right'}>{h}</TableHead>)}</TableRow></TableHeader>
            <TableBody>
              {rows.map((r, i) => (
                <TableRow key={i}>{r.map((c, n) => <TableCell key={head[n]} className={left(n) ? undefined : 'text-right tabular-nums'}>{typeof c === 'object' ? c.text : c}</TableCell>)}</TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
