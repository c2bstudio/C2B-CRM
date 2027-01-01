'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import type { Journey } from '@c2b/schemas';
import { Card, CardContent, CardHeader, CardTitle } from '@c2b/ui/card';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { STATUS_LABEL as CONTRACT } from '../../contracts/status';
import { STATUS_LABEL as PROJECT } from '../../projects/status';
import { STATUS_LABEL as QUOTE } from '../../proposals/status';
import { LoadingLines } from '../../loading-parts';

type State = 'done' | 'doing' | 'todo';
interface Step { name: string; state: State; text: string; href?: string; start?: { href: string; label: string } }

function steps(id: string, j: Journey): Step[] {
  const { sent, paid, overdue, nextId } = j.invoices;
  return [
    { name: 'Lead', state: 'done', ...(j.lead ? { text: `Enquired ${new Date(j.lead.createdAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`, href: `/leads/${j.lead.id}` } : { text: 'Added as a contact' }) },
    j.quote
      ? { name: 'Quote', state: j.quote.status === 'accepted' ? 'done' : 'doing', text: QUOTE[j.quote.status], href: `/proposals/${j.quote.id}` }
      : { name: 'Quote', state: 'todo', text: 'None yet', start: { href: `/proposals?for=${id}`, label: 'Write a quote' } },
    j.contract
      ? { name: 'Contract', state: j.contract.status === 'signed' ? 'done' : 'doing', text: CONTRACT[j.contract.status], href: `/contracts/${j.contract.id}` }
      : { name: 'Contract', state: 'todo', text: 'None yet', start: j.quote?.status === 'accepted' ? { href: `/proposals/${j.quote.id}`, label: 'Make it from the quote' } : { href: `/contracts?for=${id}`, label: 'Write a contract' } },
    j.project
      ? { name: 'Project', state: j.project.status === 'done' ? 'done' : 'doing', text: j.project.status === 'done' ? PROJECT.done : `${PROJECT[j.project.status]}, ${j.project.progress}%`, href: `/projects/${j.project.id}` }
      : { name: 'Project', state: 'todo', text: 'None yet', start: { href: `/projects?for=${id}`, label: 'Start a project' } },
    { name: 'Portal', ...(j.portal.ready ? { state: 'done', text: 'Has a login' } : j.portal.invited ? { state: 'doing', text: 'Invited' } : { state: 'todo', text: 'Not invited', start: { href: '#portal', label: 'Invite them' } }) },
    sent
      ? { name: 'Payment', state: paid === sent ? 'done' : 'doing', text: overdue ? `${overdue} overdue` : `${paid} of ${sent} paid`, ...(nextId && { href: `/invoices/${nextId}` }) }
      : { name: 'Payment', state: 'todo', text: 'Nothing sent', start: j.quote?.status === 'accepted' ? { href: `/proposals/${j.quote.id}`, label: 'Bill the quote' } : { href: `/invoices?for=${id}`, label: 'Write an invoice' } },
  ];
}

const SAID: Record<State, string> = { done: 'done', doing: 'under way', todo: 'not started' };

/** Where this client stands from enquiry to payment, with the way to start each step. */
export function JourneyCard({ contactId, canWrite, version }: { contactId: string; canWrite: boolean; /** Bumped when something on the page moved the client on. */ version: number }) {
  const [journey, setJourney] = useState<Journey | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api<Journey>(`/v1/contacts/${contactId}/journey`).then((j) => { if (live) { setJourney(j); setError(null); } }, (err) => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, [contactId, version]);

  return (
    <Card>
      <CardHeader><CardTitle>From enquiry to payment</CardTitle></CardHeader>
      <CardContent>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : !journey ? <LoadingLines /> : (
          <ol className="flex flex-col sm:flex-row">
            {steps(contactId, journey).map((s, i, all) => (
              <li key={s.name} className="relative flex flex-1 gap-3 pb-5 last:pb-0 sm:flex-col sm:gap-2 sm:pr-3 sm:pb-0">
                {i < all.length - 1 && <span aria-hidden className={`absolute top-6 bottom-0 left-3 w-0.5 -translate-x-1/2 sm:top-3 sm:right-0 sm:bottom-auto sm:left-6 sm:h-0.5 sm:w-auto sm:translate-x-0 sm:-translate-y-1/2 ${s.state === 'done' ? 'bg-success' : 'bg-border'}`} />}
                <span aria-hidden className={`relative grid size-6 shrink-0 place-items-center rounded-full border-2 text-xs font-semibold ${s.state === 'done' ? 'border-success bg-success text-white' : s.state === 'doing' ? 'border-brand bg-card text-brand-strong' : 'border-border bg-card text-muted-foreground'}`}>
                  {s.state === 'done' ? <Check className="size-3.5" /> : i + 1}
                </span>
                <span className="min-w-0 text-sm">
                  <span className="block font-medium">{s.name}<span className="sr-only">, {SAID[s.state]}</span></span>
                  {s.href ? <Link href={s.href} className="text-muted-foreground underline underline-offset-2 hover:text-foreground">{s.text}</Link> : <span className="text-muted-foreground">{s.text}</span>}
                  {s.start && canWrite && <Link href={s.start.href} className="block font-medium text-brand-strong hover:underline">{s.start.label}</Link>}
                </span>
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}
