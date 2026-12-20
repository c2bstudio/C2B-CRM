'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { ArrowLeft, FileUp } from 'lucide-react';
import { IMPORT_BATCH, type CustomEntity, type RecordImportResult } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { NativeSelect } from '@c2b/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api, ApiFailure } from '@/lib/api';
import { useSession } from '@/lib/session';
import { parseCsv, rowRef } from '@/lib/csv';
import { useCustomFields } from './custom-fields';

/** A record field the file can fill: its key in the API's row, its label, and the column names it usually has (lower case, no spaces). */
export type ImportField = [string, string, string[]];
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
/** The longest custom value the API keeps. */
const MAX_CUSTOM = 1000;
/** Characters only, so a cut never splits an emoji. */
const cut = (v: string, max: number) => Array.from(v).slice(0, max).join('');
/** UTF-16 units, as the API counts custom text; a cut never leaves half an emoji. */
const cutUnits = (v: string, max: number) => (v.length <= max ? v : v.slice(0, max).replace(/[\uD800-\uDBFF]$/, ''));
interface Progress { done: number; created: number; updated: number; skipped: number; failed: { row: number; reason: string }[] }

/** What one import screen brings in. */
export interface ImportConfig {
  entity: CustomEntity;
  /** Plural, lower case: "leads". */
  noun: string;
  list: string;
  /** The batch endpoint, and the one that also takes custom cells when that differs. */
  endpoint: string;
  customEndpoint?: string;
  fields: ImportField[];
  /** A row needs one of these matched. */
  needs: string[];
  /** Matching existing records: say how, and offer skip or fill. */
  matching?: string;
  intro: string;
}

/** The import screen: choose a CSV file, match its columns, check the first rows, import in batches. */
export function ImportPage({ entity, noun, list, endpoint, customEndpoint = endpoint, fields: FIELDS, needs, matching, intro }: ImportConfig) {
  const { me } = useSession();
  const allowed = me.role === 'owner' || me.role === 'admin';
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [map, setMap] = useState<Partial<Record<string, number>>>({});
  const [onMatch, setOnMatch] = useState<'skip' | 'fill'>('skip');
  const { fields: customFields, status: fieldsStatus } = useCustomFields(entity);
  /** Columns matched to custom fields, by field key. */
  const [customMap, setCustomMap] = useState<Record<string, number>>({});
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const here = useRef(true);
  /** The latest file chosen: a slower read of an earlier one never replaces it. */
  const picked = useRef(0);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);

  async function pick(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const turn = ++picked.current;
    setError(null);
    setProgress(null);
    if (file.size > 10 * 1024 * 1024) return setError('That file is over 10 MB. Split it into smaller files.');
    const text = await file.text();
    if (turn !== picked.current) return;
    const all = parseCsv(text);
    const top = all.findIndex((r) => r.some((v) => v.trim() !== ''));
    const header = top >= 0 ? all[top] : undefined;
    const rows = all.map((cells, i) => ({ n: i + 1, cells })).slice(top + 1).filter((l) => l.cells.some((v) => v.trim() !== ''));
    if (!header || !rows.length) return setError('That file has no rows under its header line.');
    if (rows.length > MAX_ROWS) return setError(`That file has ${rows.length.toLocaleString()} rows. Import at most ${MAX_ROWS.toLocaleString()} at a time.`);
    const guess: Partial<Record<string, number>> = {};
    for (const [field, , names] of FIELDS) {
      const at = header.findIndex((h) => names.includes(key(h)));
      if (at >= 0) guess[field] = at;
    }
    // A custom field matches a free column named like its label or its key; with two
    // such columns, or two fields wanting one column, the person picks.
    const taken = new Set(Object.values(guess));
    const wants = customFields.map((f) => [f.key, header.flatMap((h, i) => (!taken.has(i) && (key(h) === key(f.label) || key(h) === key(f.key)) ? [i] : []))] as const);
    const customGuess: Record<string, number> = {};
    for (const [k, cols] of wants) {
      if (cols.length === 1 && wants.filter(([, c]) => c.includes(cols[0]!)).length === 1) customGuess[k] = cols[0]!;
    }
    setSheet({ name: file.name, header, rows });
    setMap(guess);
    setCustomMap(customGuess);
  }

  async function run() {
    if (!sheet || running) return;
    setRunning(true);
    setError(null);
    const p: Progress = { done: 0, created: 0, updated: 0, skipped: 0, failed: [] };
    setProgress({ ...p });
    try {
      const encoder = new TextEncoder();
      let next = 0;
      while (next < sheet.rows.length) {
        // Up to IMPORT_BATCH rows, and fewer when long text would make the request too big.
        const batch: Line[] = [];
        const rows: Record<string, unknown>[] = [];
        let bytes = 0;
        while (next < sheet.rows.length && batch.length < IMPORT_BATCH) {
          const line = sheet.rows[next]!;
          const row: Record<string, string | Record<string, string>> = { ref: await rowRef(line.cells) };
          for (const [field] of FIELDS) {
            const at = map[field];
            // The API keeps at most 3,000 characters of any field, so one row can never outgrow a request.
            const cell = at === undefined ? '' : line.cells[at]?.trim() ?? '';
            // By characters, not UTF-16 units, so an emoji is never cut in half.
            if (cell) row[field] = cut(cell, MAX_CELL);
          }
          const custom: Record<string, string> = {};
          for (const f of customFields) {
            const at = customMap[f.key];
            const cell = at === undefined ? '' : line.cells[at]?.trim() ?? '';
            // The apostrophe an export puts before =, +, - or @ is not part of the value.
            if (cell) custom[f.key] = cutUnits(cell, MAX_CUSTOM + (/^'[=+\-@\t\r]/.test(cell) ? 1 : 0));
          }
          if (Object.keys(custom).length) row.custom = custom;
          const size = encoder.encode(JSON.stringify(row)).length + 1;
          if (batch.length && bytes + size > MAX_BATCH_BYTES) break;
          bytes += size;
          batch.push(line);
          rows.push(row);
          next += 1;
        }
        const res = await api<Partial<RecordImportResult> & Pick<RecordImportResult, 'created' | 'skipped' | 'failed'>>(rows.some((r) => r.custom) ? customEndpoint : endpoint,
          { method: 'POST', body: { rows, ...(matching && { onMatch }) } });
        if (!here.current) return;
        p.done += batch.length;
        p.created += res.created;
        p.updated += res.updated ?? 0;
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

  const Noun = noun[0]!.toUpperCase() + noun.slice(1);
  const back = <Link href={list} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> {Noun}</Link>;
  if (!allowed) return <div className="grid gap-4">{back}<Alert><AlertTitle>Only owners and admins import {noun}.</AlertTitle></Alert></div>;
  const ready = needs.some((f) => map[f] !== undefined);
  const needText = needs.map((f) => FIELDS.find(([k]) => k === f)![1].toLowerCase()).join(needs.length > 2 ? ', ' : ' or ').replace(/, ([^,]*)$/, ' or $1');

  // After a full run, or one stopped by an error: what went in so far, and every row refused.
  const finished = progress && sheet && !running && progress.done > 0;
  const preview = sheet?.rows.slice(0, 5).map((l) => l.cells) ?? [];
  // Every matched column, standard then custom, as [react key, label, column].
  const used = [
    ...FIELDS.filter(([f]) => map[f] !== undefined).map(([f, label]) => [f, label, map[f]!] as const),
    ...customFields.filter((f) => customMap[f.key] !== undefined).map((f) => [`custom.${f.key}`, f.label, customMap[f.key]!] as const),
  ];
  return (
    <div className="grid gap-6">
      {back}
      <header>
        <h1 className="text-2xl font-semibold">Import {noun}</h1>
        <p className="text-sm text-muted-foreground">{intro}</p>
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">1. Choose the file</CardTitle>
          <CardDescription>The first line must name the columns. Importing the same file again skips rows already in.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-3">
          <Button variant="outline" asChild disabled={running || fieldsStatus !== 'ready'}>
            <label className="cursor-pointer"><FileUp /> {sheet ? 'Choose another file' : 'Choose CSV file'}
              {/* Custom columns are matched when the file is read, so the field list must be in first. */}
              <input type="file" accept=".csv,text/csv" className="sr-only" onChange={(e) => void pick(e)} disabled={running || fieldsStatus !== 'ready'} />
            </label>
          </Button>
          {fieldsStatus === 'loading' && <span className="text-sm text-muted-foreground">Loading custom fields…</span>}
          {fieldsStatus === 'failed' && <span className="text-sm text-destructive">Could not load the custom fields. Reload the page to try again.</span>}
          {sheet && <span className="text-sm text-muted-foreground">{sheet.name}: {sheet.rows.length.toLocaleString()} rows</span>}
        </CardContent>
      </Card>

      {sheet && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">2. Match the columns</CardTitle>
            <CardDescription>Columns with familiar names are matched already. Rows need a {needText}.{customFields.length > 0 && " Custom dates go in as YYYY-MM-DD, and ticks as yes or no."}</CardDescription>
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
            {customFields.map((f) => (
              <label key={f.key} className="grid gap-1 text-sm">
                <span className="text-muted-foreground">{f.label}</span>
                <NativeSelect value={customMap[f.key] ?? ''} disabled={running}
                  onChange={(e) => setCustomMap((m) => {
                    const { [f.key]: _old, ...rest } = m;
                    return e.target.value === '' ? rest : { ...rest, [f.key]: Number(e.target.value) };
                  })}>
                  <option value="">Not imported</option>
                  {sheet.header.map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}</option>)}
                </NativeSelect>
              </label>
            ))}
          </CardContent>
          {matching && (
            <CardContent className="grid gap-1 pt-0 text-sm">
              <label className="grid w-fit gap-1">
                <span className="text-muted-foreground">{matching}</span>
                <NativeSelect value={onMatch} disabled={running} onChange={(e) => setOnMatch(e.target.value as 'skip' | 'fill')}>
                  <option value="skip">Leave it as it is</option>
                  <option value="fill">Fill in only its empty fields</option>
                </NativeSelect>
              </label>
            </CardContent>
          )}
        </Card>
      )}

      {sheet && used.length > 0 && (
        <Card className="gap-0 overflow-hidden py-0">
          <CardHeader className="py-4"><CardTitle className="text-base">3. Check the first rows, then import</CardTitle></CardHeader>
          <div className="overflow-x-auto border-y">
            <Table>
              <TableHeader><TableRow>{used.map(([k, label]) => <TableHead key={k} className="whitespace-nowrap">{label}</TableHead>)}</TableRow></TableHeader>
              <TableBody>
                {preview.map((cells, r) => (
                  <TableRow key={r}>{used.map(([k, , at]) => <TableCell key={k} className="max-w-56 truncate">{cells[at]}</TableCell>)}</TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <div className="flex flex-wrap items-center gap-3 p-4">
            <Button onClick={() => void run()} disabled={running || !ready}>
              {running ? `Importing… ${progress?.done.toLocaleString() ?? 0} of ${sheet.rows.length.toLocaleString()}` : `Import ${sheet.rows.length.toLocaleString()} rows`}
            </Button>
            {!ready && <span className="text-sm text-muted-foreground">Match a {needText} column first.</span>}
          </div>
        </Card>
      )}

      {finished && (
        <Alert variant={progress.failed.length ? 'default' : 'brand'}>
          <AlertTitle>{progress.done < sheet.rows.length ? `Stopped after ${progress.done.toLocaleString()} of ${sheet.rows.length.toLocaleString()} rows: ` : ''}{progress.created.toLocaleString()} {noun} added{progress.updated ? `, ${progress.updated.toLocaleString()} filled in` : ''}{progress.skipped ? `, ${progress.skipped.toLocaleString()} already in` : ''}{progress.failed.length ? `, ${progress.failed.length} not imported` : ''}.</AlertTitle>
          <AlertDescription className="grid gap-2">
            {progress.failed.length > 0 && (
              <ul className="max-h-48 list-disc overflow-y-auto pl-5 text-sm">
                {progress.failed.map((f) => <li key={f.row}>Row {f.row}: {f.reason}</li>)}
              </ul>
            )}
            <Link href={list} className="w-fit text-sm font-medium underline underline-offset-4">See the {noun}</Link>
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
