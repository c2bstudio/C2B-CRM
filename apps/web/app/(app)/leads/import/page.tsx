'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { ArrowLeft, FileUp } from 'lucide-react';
import { IMPORT_BATCH, type ImportLeadRow, type ImportResult } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { NativeSelect } from '@c2b/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api, ApiFailure } from '@/lib/api';
import { useSession } from '@/lib/session';
import { parseCsv, rowRef } from './csv';

type Field = Exclude<keyof ImportLeadRow, 'ref'>;
/** Lead fields, in the order shown, with the column names each usually has (lower case, no spaces). */
const FIELDS: [Field, string, string[]][] = [
  ['name', 'Name', ['name', 'fullname', 'contactname']],
  ['email', 'Email', ['email', 'emailaddress']],
  ['phone', 'Phone', ['phone', 'mobile', 'phonenumber', 'whatsapp']],
  ['company', 'Company', ['company', 'companyname', 'business']],
  ['source', 'Source', ['source', 'leadsource']],
  ['status', 'Status', ['status', 'stage']],
  ['leadScore', 'Score or rating', ['leadscore', 'score', 'rating']],
  ['createdAt', 'Date received', ['createdat', 'date', 'timestamp', 'received', 'created']],
  ['service', 'Service', ['service', 'interest']],
  ['budget', 'Budget', ['budget']],
  ['timeline', 'Timeline', ['timeline']],
  ['message', 'Message', ['message', 'notes', 'comments', 'enquiry']],
  ['websiteUrl', 'Their website', ['websiteurl', 'website']],
  ['scheduledSlot', 'Booked call', ['scheduledslot', 'slot']],
  ['scheduledStartIso', 'Booked call time', ['scheduledstartiso', 'scheduledstart']],
  ['meetLink', 'Meet link', ['meetlink']],
  ['utm_source', 'UTM source', ['utmsource', 'utm_source']],
  ['utm_medium', 'UTM medium', ['utmmedium', 'utm_medium']],
  ['utm_campaign', 'UTM campaign', ['utmcampaign', 'utm_campaign']],
  ['utm_term', 'UTM term', ['utmterm', 'utm_term']],
];
/** Rows a file may hold; a bigger sheet is split into several files. */
const MAX_ROWS = 10_000;
const key = (h: string) => h.toLowerCase().replace(/[\s_-]/g, '');

/** A data row and its number in the spreadsheet (the header is row 1). */
interface Line { n: number; cells: string[] }
interface Sheet { name: string; header: string[]; rows: Line[] }
/** Keeps each request well under the API's 1 MB body limit, whatever the script. */
const MAX_BATCH_BYTES = 600_000;
/** The longest field the API keeps (a message); longer cells are cut before sending. */
const MAX_CELL = 3000;
interface Progress { done: number; created: number; skipped: number; failed: { row: number; reason: string }[] }

export default function ImportLeadsPage() {
  const { me } = useSession();
  const allowed = me.role === 'owner' || me.role === 'admin';
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [map, setMap] = useState<Partial<Record<Field, number>>>({});
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);

  async function pick(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setProgress(null);
    if (file.size > 10 * 1024 * 1024) return setError('That file is over 10 MB. Split it into smaller files.');
    const all = parseCsv(await file.text());
    const top = all.findIndex((r) => r.some((v) => v.trim() !== ''));
    const header = top >= 0 ? all[top] : undefined;
    const rows = all.map((cells, i) => ({ n: i + 1, cells })).slice(top + 1).filter((l) => l.cells.some((v) => v.trim() !== ''));
    if (!header || !rows.length) return setError('That file has no rows under its header line.');
    if (rows.length > MAX_ROWS) return setError(`That file has ${rows.length.toLocaleString()} rows. Import at most ${MAX_ROWS.toLocaleString()} at a time.`);
    const guess: Partial<Record<Field, number>> = {};
    for (const [field, , names] of FIELDS) {
      const at = header.findIndex((h) => names.includes(key(h)));
      if (at >= 0) guess[field] = at;
    }
    setSheet({ name: file.name, header, rows });
    setMap(guess);
  }

  async function run() {
    if (!sheet || running) return;
    setRunning(true);
    setError(null);
    const p: Progress = { done: 0, created: 0, skipped: 0, failed: [] };
    setProgress({ ...p });
    try {
      const encoder = new TextEncoder();
      let next = 0;
      while (next < sheet.rows.length) {
        // Up to IMPORT_BATCH rows, and fewer when long text would make the request too big.
        const batch: Line[] = [];
        const rows: ImportLeadRow[] = [];
        let bytes = 0;
        while (next < sheet.rows.length && batch.length < IMPORT_BATCH) {
          const line = sheet.rows[next]!;
          const row: Record<string, string> = { ref: await rowRef(line.cells) };
          for (const [field] of FIELDS) {
            const at = map[field];
            // The API keeps at most 3,000 characters of any field, so one row can never outgrow a request.
            const cell = at === undefined ? '' : line.cells[at]?.trim() ?? '';
            // By characters, not UTF-16 units, so an emoji is never cut in half.
            if (cell) row[field] = Array.from(cell).slice(0, MAX_CELL).join('');
          }
          const size = encoder.encode(JSON.stringify(row)).length + 1;
          if (batch.length && bytes + size > MAX_BATCH_BYTES) break;
          bytes += size;
          batch.push(line);
          rows.push(row as ImportLeadRow);
          next += 1;
        }
        const res = await api<ImportResult>('/v1/leads/import', { method: 'POST', body: { rows } });
        if (!here.current) return;
        p.done += batch.length;
        p.created += res.created;
        p.skipped += res.skipped;
        p.failed.push(...res.failed.map((f) => ({ row: batch[f.index]!.n, reason: f.reason })));
        setProgress({ ...p, failed: [...p.failed] });
      }
    } catch (err) {
      if (here.current) setError(`${err instanceof ApiFailure ? err.message : 'Could not reach the server'}. Rows already imported stay; importing the file again skips them.`);
    } finally {
      if (here.current) setRunning(false);
    }
  }

  const back = <Link href="/leads" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Leads</Link>;
  if (!allowed) return <div className="grid gap-4">{back}<Alert><AlertTitle>Only owners and admins import leads.</AlertTitle></Alert></div>;

  // After a full run, or one stopped by an error: what went in so far, and every row refused.
  const finished = progress && sheet && !running && progress.done > 0;
  const preview = sheet?.rows.slice(0, 5).map((l) => l.cells) ?? [];
  const used = FIELDS.filter(([f]) => map[f] !== undefined);
  return (
    <div className="grid gap-6">
      {back}
      <header>
        <h1 className="text-2xl font-semibold">Import leads</h1>
        <p className="text-sm text-muted-foreground">Bring in a CSV file, such as the website&apos;s Leads sheet (File › Download › CSV). Dates, statuses and form answers are kept.</p>
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">1. Choose the file</CardTitle>
          <CardDescription>The first line must name the columns. Importing the same file again skips rows already in.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-3">
          <Button variant="outline" asChild disabled={running}>
            <label className="cursor-pointer"><FileUp /> {sheet ? 'Choose another file' : 'Choose CSV file'}
              <input type="file" accept=".csv,text/csv" className="sr-only" onChange={(e) => void pick(e)} disabled={running} />
            </label>
          </Button>
          {sheet && <span className="text-sm text-muted-foreground">{sheet.name}: {sheet.rows.length.toLocaleString()} rows</span>}
        </CardContent>
      </Card>

      {sheet && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">2. Match the columns</CardTitle>
            <CardDescription>Columns with familiar names are matched already. Rows need a name, email or phone.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {FIELDS.map(([field, label]) => (
              <label key={field} className="grid gap-1 text-sm">
                <span className="text-muted-foreground">{label}</span>
                <NativeSelect value={map[field] ?? ''} disabled={running}
                  onChange={(e) => setMap((m) => ({ ...m, [field]: e.target.value === '' ? undefined : Number(e.target.value) }))}>
                  <option value="">Not imported</option>
                  {sheet.header.map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}</option>)}
                </NativeSelect>
              </label>
            ))}
          </CardContent>
        </Card>
      )}

      {sheet && used.length > 0 && (
        <Card className="gap-0 overflow-hidden py-0">
          <CardHeader className="py-4"><CardTitle className="text-base">3. Check the first rows, then import</CardTitle></CardHeader>
          <div className="overflow-x-auto border-y">
            <Table>
              <TableHeader><TableRow>{used.map(([f, label]) => <TableHead key={f} className="whitespace-nowrap">{label}</TableHead>)}</TableRow></TableHeader>
              <TableBody>
                {preview.map((cells, r) => (
                  <TableRow key={r}>{used.map(([f]) => <TableCell key={f} className="max-w-56 truncate">{cells[map[f]!]}</TableCell>)}</TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <div className="flex flex-wrap items-center gap-3 p-4">
            <Button onClick={() => void run()} disabled={running || (map.name === undefined && map.email === undefined && map.phone === undefined)}>
              {running ? `Importing… ${progress?.done.toLocaleString() ?? 0} of ${sheet.rows.length.toLocaleString()}` : `Import ${sheet.rows.length.toLocaleString()} rows`}
            </Button>
            {map.name === undefined && map.email === undefined && map.phone === undefined && <span className="text-sm text-muted-foreground">Match a name, email or phone column first.</span>}
          </div>
        </Card>
      )}

      {finished && (
        <Alert variant={progress.failed.length ? 'default' : 'brand'}>
          <AlertTitle>{progress.done < sheet.rows.length ? `Stopped after ${progress.done.toLocaleString()} of ${sheet.rows.length.toLocaleString()} rows: ` : ''}{progress.created.toLocaleString()} leads added{progress.skipped ? `, ${progress.skipped.toLocaleString()} already in` : ''}{progress.failed.length ? `, ${progress.failed.length} not imported` : ''}.</AlertTitle>
          <AlertDescription className="grid gap-2">
            {progress.failed.length > 0 && (
              <ul className="max-h-48 list-disc overflow-y-auto pl-5 text-sm">
                {progress.failed.map((f) => <li key={f.row}>Row {f.row}: {f.reason}</li>)}
              </ul>
            )}
            <Link href="/leads" className="w-fit text-sm font-medium underline underline-offset-4">See the leads</Link>
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
