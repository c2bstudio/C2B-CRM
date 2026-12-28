'use client';

import { useState } from 'react';
import { Gauge, ListCollapse } from 'lucide-react';
import type { AiAnswer } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { useAssistant } from '@/lib/ai';
import { formatMoney } from '@/lib/money';
import { errorMessage } from '@/lib/save';

/** A summary of a lead or contact, and a score for a lead. Not there while the assistant is off. */
export function RecordAi({ about, id, canWrite, onScore, blocked = false }: { about: 'lead' | 'contact'; id: string; canWrite: boolean; onScore?: (score: number) => Promise<void>; blocked?: boolean }) {
  const { on, ready, pricePaise, asking, error, ask, clearError } = useAssistant(canWrite);
  const [summary, setSummary] = useState<string | null>(null);
  const [score, setScore] = useState<Extract<AiAnswer, { score: number }> | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  if (!on) return null;

  async function sumUp() {
    setFailed(null);
    const a = await ask({ kind: 'summary', about, aboutId: id });
    if (a && 'text' in a) setSummary(a.text);
  }
  async function judge() {
    setFailed(null);
    const a = await ask({ kind: 'score', about: 'lead', aboutId: id });
    if (a && 'score' in a) setScore(a);
  }
  async function use(n: number) {
    setSaving(true);
    setFailed(null);
    clearError();
    try { await onScore!(n); setScore(null); } catch (err) { setFailed(errorMessage(err)); } finally { setSaving(false); }
  }
  const busy = asking !== null || saving;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Assistant</CardTitle>
        <CardDescription>It reads the details, notes, tasks and messages here, and can be wrong. Each answer costs {formatMoney(pricePaise, 'INR')} from the wallet.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={busy || !ready} onClick={() => void sumUp()}><ListCollapse /> {asking === 'summary' ? 'Reading…' : 'Sum up'}</Button>
          {onScore && <Button variant="outline" disabled={busy || !ready} onClick={() => void judge()}><Gauge /> {asking === 'score' ? 'Reading…' : 'Suggest a score'}</Button>}
        </div>
        {!ready && <p className="text-sm text-muted-foreground">It does not answer right now. The buttons work again by themselves.</p>}
        {(failed ?? error) && <p role="alert" className="text-sm text-destructive">{failed ?? error}</p>}
        <div aria-live="polite" className="grid gap-4">
          {summary && <p className="rounded-md border bg-muted px-3 py-2 text-sm break-words whitespace-pre-wrap">{summary}</p>}
          {score && (
            <div className="grid gap-2 rounded-md border p-3 text-sm">
              <p className="font-medium">Suggested score: {score.score}</p>
              <ul className="grid list-disc gap-1 pl-5">{score.reasons.map((r, i) => <li key={i} className="break-words">{r}</li>)}</ul>
              <Button size="sm" className="w-fit" disabled={busy || blocked} onClick={() => void use(score.score)}>{saving ? 'Saving…' : 'Use this score'}</Button>
              {blocked && <p className="text-xs text-muted-foreground">Save your changes to the details first.</p>}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
