'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FileSignature, FolderKanban, Trash2 } from 'lucide-react';
import {
  createDealInput, updateDealInput,
  type CreateDealInput, type Deal, type Member, type Pipeline, type ProjectDetail, type Quote, type Stage, type UpdateDealInput,
} from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api, ApiFailure } from '@/lib/api';
import { parseMoney } from '@/lib/money';
import { errorMessage, useSave } from '@/lib/save';
import { CompanyPicker, ContactPicker } from '../contacts/contact-picker';

const TALL = 'max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg';
const DISCARD = 'Close without saving your changes?';

/** Asks before a half-filled dialog, or the page under it, is closed. */
function useDirtyGuard(onClose: () => void) {
  const dirty = useRef(false);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty.current) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);
  return {
    touch: () => { dirty.current = true; },
    clean: () => { dirty.current = false; },
    close: () => { if (!dirty.current || confirm(DISCARD)) onClose(); },
  };
}

const CHANGED = 'Someone else changed this deal meanwhile. Save again to add your changes to theirs.';

interface Values { title: string; value: string; contactId: string; companyId: string; ownerId: string; expectedClose: string; lostReason: string }

const valuesOf = (d: Deal | null): Values => ({
  title: d?.title ?? '', value: d ? String(d.valuePaise / 100) : '',
  contactId: d?.contactId ?? '', companyId: d?.companyId ?? '', ownerId: d?.ownerId ?? '', expectedClose: d?.expectedClose ?? '', lostReason: d?.lostReason ?? '',
});

function DealFields({ v, set, members, owner, disabled }: {
  v: Values; set: (patch: Partial<Values>) => void; members: Member[]; owner: string | null; disabled: boolean;
}) {
  return (
    <>
      <Field label="Title" htmlFor="deal-title">
        <Input id="deal-title" required maxLength={200} autoComplete="off" placeholder="Website redesign" value={v.title} onChange={(e) => set({ title: e.target.value })} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Value (₹)" htmlFor="deal-value">
          <Input id="deal-value" inputMode="decimal" autoComplete="off" placeholder="0" value={v.value} onChange={(e) => set({ value: e.target.value })} />
        </Field>
        <Field label="Expected close" htmlFor="deal-close">
          <Input id="deal-close" type="date" value={v.expectedClose} onChange={(e) => set({ expectedClose: e.target.value })} />
        </Field>
      </div>
      <Field label="Contact" htmlFor="deal-contact">
        <ContactPicker id="deal-contact" value={v.contactId} onChange={(contactId) => set({ contactId })} disabled={disabled} emptyLabel="None" />
      </Field>
      <Field label="Company" htmlFor="deal-company">
        <CompanyPicker id="deal-company" value={v.companyId} onChange={(companyId) => set({ companyId })} disabled={disabled} emptyLabel="None" />
      </Field>
      <Field label="Owner" htmlFor="deal-owner">
        <NativeSelect id="deal-owner" value={v.ownerId} onChange={(e) => set({ ownerId: e.target.value })}>
          <option value="">No owner</option>
          {/* The saved owner stays selectable even if the team list did not load. */}
          {owner && !members.some((m) => m.userId === owner) && <option value={owner}>Current owner</option>}
          {members.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
        </NativeSelect>
      </Field>
    </>
  );
}

/** Adds a deal. The same id on every try, so a retry never makes a second one. */
export function NewDealDialog({ id, pipeline, stageId, members, onSending, onTaken, onMade, onClose }: {
  id: string; pipeline: Pipeline; stageId: string; members: Member[];
  onSending: (id: string) => void; onTaken: (id: string) => void; onMade: (deal: Deal) => void; onClose: () => void;
}) {
  const guard = useDirtyGuard(onClose);
  const { error, busy, run } = useSave(createDealInput);
  const [v, setV] = useState(valuesOf(null));
  const [stage, setStage] = useState(stageId);
  const [valueError, setValueError] = useState<string | null>(null);
  const open = pipeline.stages.filter((s) => s.kind === 'open' && !s.archivedAt);
  // The picked stage, unless it was archived meanwhile.
  const picked = open.some((s) => s.id === stage) ? stage : stageId;

  function submit(e: FormEvent) {
    e.preventDefault();
    const valuePaise = v.value.trim() ? parseMoney(v.value) : 0;
    setValueError(valuePaise === null ? 'Enter an amount like 25000 or 25000.50' : null);
    if (valuePaise === null) return;
    void run({
      id, pipelineId: pipeline.id, stageId: picked, title: v.title, valuePaise,
      contactId: v.contactId || null, companyId: v.companyId || null, ownerId: v.ownerId || null, expectedClose: v.expectedClose || null,
    }, async (data: CreateDealInput) => {
      onSending(id);
      const deal = await api<Deal>('/v1/deals', { method: 'POST', body: data }).catch((err: unknown) => {
        if (!(err instanceof ApiFailure) || err.code !== 'id_taken') throw err;
        // An earlier try was saved but its answer was lost, and the form changed since.
        onTaken(id);
        throw new ApiFailure(409, 'id_taken', 'Your earlier try was saved. Close this and open the deal to change it. If it is not there, it was deleted since: add it again.');
      });
      guard.clean();
      onMade(deal);
    });
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) guard.close(); }}>
      <DialogContent className={TALL}>
        <DialogHeader>
          <DialogTitle>New deal</DialogTitle>
          <DialogDescription>A piece of work you hope to win, in {pipeline.name}.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <fieldset disabled={busy} className="grid min-w-0 gap-4">
            <DealFields v={v} members={members} owner={null} disabled={busy} set={(patch) => { guard.touch(); setV((x) => ({ ...x, ...patch })); }} />
            <Field label="Stage" htmlFor="deal-stage">
              <NativeSelect id="deal-stage" value={picked} onChange={(e) => { guard.touch(); setStage(e.target.value); }}>
                {open.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </NativeSelect>
            </Field>
          </fieldset>
          {(valueError ?? error) && <p role="alert" className="text-sm text-destructive">{valueError ?? error}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" onClick={guard.close} disabled={busy}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? 'Adding…' : 'Add deal'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** One deal: its details, and once it is won, the project and proposal made from it. */
export function DealDialog({ deal, stage, members, canWrite, onSaved, onDeleted, onClose }: {
  deal: Deal; stage: Stage | undefined; members: Member[]; canWrite: boolean;
  onSaved: (deal: Deal) => void; onDeleted: (id: string) => void; onClose: () => void;
}) {
  const guard = useDirtyGuard(onClose);
  const { error, busy, done, run } = useSave(updateDealInput);
  /** What the form started from: only fields changed here are sent, so a teammate's edits to others stay. */
  const [start, setStart] = useState(() => valuesOf(deal));
  const [v, setV] = useState(start);
  const [current, setCurrent] = useState(deal);
  const [note, setNote] = useState<string | null>(null);
  const [acting, setActing] = useState(false);
  const locked = !canWrite || busy || acting;

  function take(next: Deal) {
    setCurrent(next);
    onSaved(next);
  }

  /** Brings the form up to a newer copy of the deal: fields not edited here follow it, edited ones stay. True when it had changed. */
  function adopt(latest: Deal): boolean {
    const theirs = valuesOf(latest);
    const keys = Object.keys(theirs) as (keyof Values)[];
    const changed = keys.some((k) => theirs[k] !== start[k]);
    setV((mine) => Object.fromEntries(keys.map((k) => [k, mine[k] === start[k] ? theirs[k] : mine[k]])) as unknown as Values);
    setStart(theirs);
    take(latest);
    return changed;
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    setNote(null);
    const valuePaise = v.value.trim() ? parseMoney(v.value) : 0;
    if (valuePaise === null) return setNote('Enter an amount like 25000 or 25000.50');
    const body = {
      expectedRevision: current.revision,
      ...(v.title !== start.title && { title: v.title }),
      ...(v.value !== start.value && { valuePaise }),
      ...(v.contactId !== start.contactId && { contactId: v.contactId || null }),
      ...(v.companyId !== start.companyId && { companyId: v.companyId || null }),
      ...(v.ownerId !== start.ownerId && { ownerId: v.ownerId || null }),
      ...(v.expectedClose !== start.expectedClose && { expectedClose: v.expectedClose || null }),
      ...(current.status === 'lost' && v.lostReason !== start.lostReason && { lostReason: v.lostReason }),
    };
    void run(body, async (data: UpdateDealInput) => {
      try {
        const saved = await api<Deal>(`/v1/deals/${deal.id}`, { method: 'PATCH', body: data });
        guard.clean();
        const fresh = valuesOf(saved);
        setStart(fresh);
        setV(fresh);
        take(saved);
      } catch (err) {
        if (err instanceof ApiFailure && err.code === 'stale' && err.details.deal) {
          adopt(err.details.deal as Deal);
          throw new ApiFailure(409, 'stale', CHANGED);
        }
        throw err;
      }
    });
  }

  async function act(work: () => Promise<void>) {
    if (acting) return;
    setActing(true);
    setNote(null);
    try { await work(); } catch (err) { setNote(errorMessage(err)); } finally { setActing(false); }
  }
  const make = (what: 'project' | 'proposal') => act(async () => {
    await api<ProjectDetail | Quote>(`/v1/deals/${deal.id}/${what}`, { method: 'POST' });
    // The deal read back carries a teammate's edits too, so the form must not save over them unseen.
    if (adopt(await api<Deal>(`/v1/deals/${deal.id}`))) setNote(CHANGED);
  });
  const remove = () => {
    if (!confirm(`Delete the deal ${current.title}? You can't undo this from here.`)) return;
    void act(async () => {
      await api(`/v1/deals/${deal.id}`, { method: 'DELETE' });
      guard.clean();
      onDeleted(deal.id);
    });
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy && !acting) guard.close(); }}>
      <DialogContent className={TALL}>
        <DialogHeader>
          <DialogTitle className="pr-6 leading-snug break-words">{current.title}</DialogTitle>
          <DialogDescription>{current.status === 'open' ? `In ${stage?.name ?? 'the pipeline'}` : current.status === 'won' ? 'Won' : 'Lost'}</DialogDescription>
        </DialogHeader>
        {current.status === 'won' && (
          <div className="flex flex-wrap gap-2 rounded-md border p-3">
            {current.projectId
              ? <Button asChild size="sm" variant="outline"><Link href={`/projects/${current.projectId}`}><FolderKanban /> Open project</Link></Button>
              : canWrite && <Button size="sm" variant="outline" disabled={locked} onClick={() => void make('project')}><FolderKanban /> Create project</Button>}
            {current.quoteId
              ? <Button asChild size="sm" variant="outline"><Link href={`/proposals/${current.quoteId}`}><FileSignature /> Open proposal</Link></Button>
              : canWrite && <Button size="sm" variant="outline" disabled={locked} onClick={() => void make('proposal')}><FileSignature /> Create proposal</Button>}
          </div>
        )}
        <form onSubmit={submit} noValidate className="grid gap-4">
          <fieldset disabled={locked} className="grid min-w-0 gap-4">
            <DealFields v={v} members={members} owner={current.ownerId} disabled={locked} set={(patch) => { guard.touch(); setV((x) => ({ ...x, ...patch })); }} />
            {current.status === 'lost' && (
              <Field label="Why it was lost" htmlFor="deal-reason">
                <Textarea id="deal-reason" rows={2} maxLength={500} value={v.lostReason} onChange={(e) => { guard.touch(); setV((x) => ({ ...x, lostReason: e.target.value })); }} />
              </Field>
            )}
          </fieldset>
          {(note ?? error) && <p role="alert" className="text-sm text-destructive">{note ?? error}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            {canWrite
              ? <Button type="button" variant="ghost" onClick={remove} disabled={locked}><Trash2 /> Delete</Button>
              : <span />}
            <div className="flex items-center gap-2">
              <span role="status" className="text-sm text-muted-foreground">{done ? 'Saved' : ''}</span>
              <Button type="button" variant="ghost" onClick={guard.close} disabled={busy || acting}>Close</Button>
              {canWrite && <Button type="submit" disabled={locked}>{busy ? 'Saving…' : 'Save'}</Button>}
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** A lost deal needs a reason before it moves. */
export function LostDialog({ deal, onConfirm, onClose }: { deal: Deal; onConfirm: (reason: string) => void; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const guard = useDirtyGuard(onClose);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) guard.close(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Mark as lost</DialogTitle>
          <DialogDescription>Why did {deal.title} not go ahead? It helps you see what to change.</DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); if (reason.trim()) onConfirm(reason.trim()); }}>
          <Field label="Reason" htmlFor="lost-reason">
            <Textarea id="lost-reason" autoFocus rows={3} maxLength={500} placeholder="Budget, timing, chose someone else…" value={reason} onChange={(e) => { guard.touch(); setReason(e.target.value); }} />
          </Field>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" onClick={guard.close}>Cancel</Button>
            <Button type="submit" disabled={!reason.trim()}>Mark as lost</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
