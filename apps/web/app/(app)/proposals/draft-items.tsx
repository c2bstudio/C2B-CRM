'use client';

import { useState } from 'react';
import { Sparkles } from 'lucide-react';
import { askAiInput } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { Textarea } from '@c2b/ui/textarea';
import { useAssistant } from '@/lib/ai';
import { formatMoney } from '@/lib/money';
import { uuidv7 } from '@/lib/uuid';
import { AssistantNote } from '../assistant-note';
import type { Row } from '../line-items';

/** Suggests items from a short description. They land in the form, unsaved, for a person to check. */
export function DraftItems({ quoteId, currency, disabled, otherCurrency, onAsking, onItems }: {
  quoteId: string; currency: string; disabled: boolean; /** The currency was changed and not saved: earlier prices would be read in the old one. */ otherCurrency: boolean;
  onAsking: (asking: boolean) => void; onItems: (rows: Row[]) => void;
}) {
  const ai = useAssistant(true);
  const [brief, setBrief] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<string[] | null>(null);
  if (!ai.on && !check) return null;

  async function draft() {
    const question = { kind: 'quote' as const, about: 'quote' as const, aboutId: quoteId, currency, brief: brief.trim() };
    const parsed = askAiInput.safeParse({ ...question, id: uuidv7() });
    setError(!parsed.success ? parsed.error.issues[0]!.message : otherCurrency ? 'You changed the currency. Save the draft first.' : null);
    if (!parsed.success || otherCurrency) return;
    setCheck(null);
    onAsking(true);
    const answer = await ai.ask(question).finally(() => onAsking(false));
    if (!answer || !('items' in answer)) return;
    onItems(answer.items.map((i) => ({ key: uuidv7(), description: i.description, qty: String(i.qty), price: i.unitPaise === null ? '' : (i.unitPaise / 100).toFixed(2), hsn: '', taxRateBp: i.taxRateBp })));
    setCheck(answer.check);
    setBrief('');
  }
  const said = error ?? ai.error;
  return (
    <fieldset disabled={disabled || !!ai.asking} className="grid gap-3 rounded-md border bg-muted/40 p-4">
      <Field label="Describe the work, and get the items" htmlFor="q-brief" hint={`Name your prices if you have them. ${formatMoney(ai.pricePaise, 'INR')} from your wallet for each draft.`}>
        <Textarea id="q-brief" rows={3} maxLength={2000} value={brief} onChange={(e) => setBrief(e.target.value)} placeholder="A 5-page website for a bakery with online orders, ₹45,000 in all, and hosting for a year at ₹3,000" />
      </Field>
      <Button type="button" variant="outline" size="sm" className="w-fit" disabled={!ai.ready} onClick={() => void draft()}><Sparkles /> {ai.asking ? 'Drafting…' : 'Draft the items'}</Button>
      <AssistantNote ready={ai.ready} />
      {said && <p role="alert" className="text-sm text-destructive">{said}</p>}
      <div role="status" className="text-sm">
        {check && (
          <>
            <p className="font-medium">The items are below, not saved yet. Check each one{check.length ? ', and:' : '.'}</p>
            {!!check.length && <ul className="mt-1 list-disc pl-5 text-muted-foreground">{check.map((c, i) => <li key={i} className="break-words">{c}</li>)}</ul>}
          </>
        )}
      </div>
    </fieldset>
  );
}
