'use client';

import type { ReactNode } from 'react';
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import {
  WEBHOOK_EVENTS, WORKFLOW_ACTIONS, WORKFLOW_FIELDS, WORKFLOW_OPS, workingLeadStatus,
  type Member, type Tag, type WhatsappTemplate, type WorkflowOp, type WorkflowStepInput, type WorkflowSubject,
} from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { STATUS_LABEL } from '../../leads/status';
import { FIELD, OP, STEP, SUBJECT } from '../words';

type Kind = WorkflowStepInput['kind'];
const UNITS = { minutes: 1, hours: 60, days: 1440 } as const;
type Unit = keyof typeof UNITS;

/** A step while it is edited: every field as typed, whichever kind it is now. */
export interface Draft {
  id: string; kind: Kind;
  amount: string; unit: Unit; on: string;
  title: string; subject: string; body: string; days: string; priority: 'low' | 'normal' | 'high'; assign: 'owner' | 'nobody';
  status: string; tagId: string; ownerId: string; templateId: string; params: string[];
  field: string; op: WorkflowOp; value: string; then: Draft[]; else: Draft[];
}
const newStep = (kind: Kind, subject: WorkflowSubject): Draft => ({
  id: crypto.randomUUID().slice(0, 13), kind, amount: '1', unit: 'days', on: '', title: '', subject: '', body: '', days: '1', priority: 'normal', assign: 'owner',
  status: 'contacted', tagId: '', ownerId: '', templateId: '', params: [], field: Object.keys(WORKFLOW_FIELDS[subject])[0]!, op: 'is', value: '', then: [], else: [],
});

export function toDraft(s: WorkflowStepInput, subject: WorkflowSubject): Draft {
  const base = { ...newStep(s.kind, subject), id: s.id };
  switch (s.kind) {
    case 'wait': {
      const unit = (['days', 'hours', 'minutes'] as const).find((u) => s.minutes % UNITS[u] === 0)!;
      return { ...base, amount: String(s.minutes / UNITS[unit]), unit };
    }
    case 'create_task': return { ...base, title: s.title, days: s.dueInDays === null ? '' : String(s.dueInDays), priority: s.priority, assign: s.assign };
    case 'if': return { ...base, field: s.field, op: s.op, value: s.value, then: s.then.map((x) => toDraft(x, subject)), else: s.else.map((x) => toDraft(x, subject)) };
    default: return { ...base, ...s };
  }
}

/** What is sent. A number that is not one goes on as NaN, so the schema says what is wrong. */
export function toInput(d: Draft): unknown {
  const { id, kind } = d;
  switch (kind) {
    case 'wait': return { id, kind, minutes: d.amount.trim() ? Number(d.amount) * UNITS[d.unit] : NaN };
    case 'wait_until': return { id, kind, on: d.on };
    case 'create_task': return { id, kind, title: d.title, dueInDays: d.days.trim() ? Number(d.days) : null, priority: d.priority, assign: d.assign };
    case 'set_status': return { id, kind, status: d.status };
    case 'add_tag': return { id, kind, tagId: d.tagId };
    case 'assign_owner': return { id, kind, ownerId: d.ownerId };
    case 'tell_webhooks': return { id, kind };
    case 'send_email': return { id, kind, subject: d.subject, body: d.body };
    case 'send_whatsapp': return { id, kind, templateId: d.templateId, params: d.params };
    case 'if': return { id, kind, field: d.field, op: d.op, value: d.op === 'set' || d.op === 'not_set' ? '' : d.value, then: d.then.map(toInput), else: d.else.map(toInput) };
  }
}

interface Shared { subject: WorkflowSubject; tags: Tag[]; members: Member[]; templates: WhatsappTemplate[]; disabled: boolean }

/** The steps of a workflow, or of one side of a condition, top to bottom. */
export function StepList({ steps, onChange, depth = 0, label, ...shared }: Shared & { steps: Draft[]; onChange: (steps: Draft[]) => void; depth?: number; label: string }) {
  const swap = (i: number, j: number) => { const next = [...steps]; [next[i], next[j]] = [next[j]!, next[i]!]; onChange(next); };
  const kinds: Kind[] = [...WORKFLOW_ACTIONS[shared.subject], 'wait', 'wait_until', ...(depth < 2 ? ['if' as const] : [])];
  return (
    <div className="grid min-w-0 gap-3">
      {steps.length > 0 && (
        <ol aria-label={label} className="grid min-w-0 gap-3">
          {steps.map((s, i) => (
            <li key={s.id} className="grid min-w-0 gap-3 rounded-md border bg-card p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="min-w-0 text-sm font-medium"><span className="text-muted-foreground tabular-nums">{i + 1}.</span> {STEP[s.kind]}</p>
                <span className="flex shrink-0">
                  <Button type="button" size="icon" variant="ghost" className="size-8" aria-label={`Move step ${i + 1}, ${STEP[s.kind]}, up`} disabled={shared.disabled || i === 0} onClick={() => swap(i, i - 1)}><ArrowUp /></Button>
                  <Button type="button" size="icon" variant="ghost" className="size-8" aria-label={`Move step ${i + 1}, ${STEP[s.kind]}, down`} disabled={shared.disabled || i === steps.length - 1} onClick={() => swap(i, i + 1)}><ArrowDown /></Button>
                  <Button type="button" size="icon" variant="ghost" className="size-8" aria-label={`Remove step ${i + 1}, ${STEP[s.kind]}`} disabled={shared.disabled} onClick={() => onChange(steps.filter((x) => x !== s))}><Trash2 /></Button>
                </span>
              </div>
              <StepFields step={s} depth={depth} {...shared} set={(patch) => onChange(steps.map((x) => (x === s ? { ...x, ...patch } : x)))} />
            </li>
          ))}
        </ol>
      )}
      {!shared.disabled && (
        <div className="sm:w-56">
          <NativeSelect aria-label={`Add a step: ${label}`} value="" onChange={(e) => onChange([...steps, newStep(e.target.value as Kind, shared.subject)])}>
            <option value="" disabled>Add a step…</option>
            {kinds.map((k) => <option key={k} value={k}>{STEP[k]}</option>)}
          </NativeSelect>
        </div>
      )}
    </div>
  );
}

function StepFields({ step: s, set, depth, ...shared }: Shared & { step: Draft; set: (patch: Partial<Draft>) => void; depth: number }) {
  const { subject, tags, members, templates, disabled } = shared;
  const hasOwner = (WORKFLOW_ACTIONS[subject] as readonly string[]).includes('assign_owner');
  const id = (name: string) => `${s.id}-${name}`;
  const row = (children: ReactNode) => <fieldset disabled={disabled} className="grid min-w-0 gap-3 sm:grid-cols-3">{children}</fieldset>;
  switch (s.kind) {
    case 'wait': return row(<>
      <Field label="How long" htmlFor={id('n')}><Input id={id('n')} inputMode="numeric" value={s.amount} onChange={(e) => set({ amount: e.target.value })} /></Field>
      <Field label="Unit" htmlFor={id('u')}><NativeSelect id={id('u')} value={s.unit} onChange={(e) => set({ unit: e.target.value as Unit })}>{Object.keys(UNITS).map((u) => <option key={u} value={u}>{u}</option>)}</NativeSelect></Field>
    </>);
    case 'wait_until': return row(<Field label="Date, from 9 in the morning" htmlFor={id('on')}><Input id={id('on')} type="date" value={s.on} onChange={(e) => set({ on: e.target.value })} /></Field>);
    case 'create_task': return (
      <div className="grid min-w-0 gap-3">
        <Field label="Task" htmlFor={id('t')}><Input id={id('t')} disabled={disabled} maxLength={200} placeholder="Call {name}" value={s.title} onChange={(e) => set({ title: e.target.value })} /></Field>
        <p className="-mt-2 text-xs text-muted-foreground">{`{name} becomes the ${subject}’s own.`}</p>
        {row(<>
          <Field label="Due in days" htmlFor={id('d')}><Input id={id('d')} inputMode="numeric" placeholder="No due date" value={s.days} onChange={(e) => set({ days: e.target.value })} /></Field>
          <Field label="Priority" htmlFor={id('p')}><NativeSelect id={id('p')} value={s.priority} onChange={(e) => set({ priority: e.target.value as Draft['priority'] })}><option value="low">Low</option><option value="normal">Normal</option><option value="high">High</option></NativeSelect></Field>
          <Field label="For" htmlFor={id('a')}><NativeSelect id={id('a')} value={hasOwner ? s.assign : 'nobody'} disabled={!hasOwner} onChange={(e) => set({ assign: e.target.value as Draft['assign'] })}>{hasOwner && <option value="owner">{`The ${subject}’s owner`}</option>}<option value="nobody">Nobody yet</option></NativeSelect></Field>
        </>)}
      </div>
    );
    case 'set_status': return row(<Field label="Status" htmlFor={id('s')}><NativeSelect id={id('s')} value={s.status} onChange={(e) => set({ status: e.target.value })}>{workingLeadStatus.options.map((x) => <option key={x} value={x}>{STATUS_LABEL[x]}</option>)}</NativeSelect></Field>);
    case 'add_tag': return row(<Field label="Tag" htmlFor={id('g')}><NativeSelect id={id('g')} value={s.tagId} onChange={(e) => set({ tagId: e.target.value })}>
      <option value="" disabled>Pick a tag</option>{s.tagId && !tags.some((t) => t.id === s.tagId) && <option value={s.tagId}>A tag that is gone</option>}{tags.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
    </NativeSelect></Field>);
    case 'assign_owner': return row(<Field label="Owner" htmlFor={id('o')}><NativeSelect id={id('o')} value={s.ownerId} onChange={(e) => set({ ownerId: e.target.value })}>
      <option value="" disabled>Pick a person</option>{s.ownerId && !members.some((m) => m.userId === s.ownerId) && <option value={s.ownerId}>Someone not in the team</option>}{members.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
    </NativeSelect></Field>);
    case 'send_email': return (
      <div className="grid min-w-0 gap-3">
        <Field label="Subject" htmlFor={id('sj')}><Input id={id('sj')} disabled={disabled} maxLength={150} value={s.subject} onChange={(e) => set({ subject: e.target.value })} /></Field>
        <Field label="Email" htmlFor={id('b')}><Textarea id={id('b')} disabled={disabled} maxLength={5000} rows={7} value={s.body} onChange={(e) => set({ body: e.target.value })} /></Field>
        <p className="-mt-1 text-xs text-muted-foreground">{`Goes to the ${subject === 'lead' || subject === 'contact' ? subject : `${SUBJECT[subject].one}’s contact`}, with a link to stop such emails. {person} becomes their name${subject === 'lead' || subject === 'contact' ? '' : ` and {name} the ${SUBJECT[subject].one}’s own`}. Someone without an email address is skipped.`}</p>
      </div>
    );
    case 'send_whatsapp': {
      const picked = templates.find((t) => t.id === s.templateId);
      const own = subject === 'lead' || subject === 'contact';
      return (
        <div className="grid min-w-0 gap-3">
          <Field label="Template" htmlFor={id('w')}><NativeSelect id={id('w')} disabled={disabled} value={s.templateId} onChange={(e) => set({ templateId: e.target.value, params: templates.find((t) => t.id === e.target.value)!.params.map(() => '') })}>
            <option value="" disabled>{templates.length ? 'Pick a template' : 'No approved template yet'}</option>{s.templateId && !picked && <option value={s.templateId}>A template that cannot be used now</option>}{templates.map((t) => <option key={t.id} value={t.id}>{`${t.name} (${t.language})`}</option>)}
          </NativeSelect></Field>
          {picked && <p className="rounded-md bg-muted p-3 text-sm break-words whitespace-pre-line">{picked.body}{picked.footer && `\n\n${picked.footer}`}</p>}
          {s.params.map((p, i) => <Field key={i} label={`Blank ${picked?.params[i] ?? i + 1}`} htmlFor={id(`w${i}`)}><Input id={id(`w${i}`)} disabled={disabled} autoComplete="off" maxLength={500} placeholder="Such as {person}" value={p} onChange={(e) => set({ params: s.params.map((x, j) => (j === i ? e.target.value : x)) })} /></Field>)}
          <p className="-mt-1 text-xs text-muted-foreground">{`Goes to the ${own ? subject : `${SUBJECT[subject].one}’s contact`}, only if they wrote to you on WhatsApp before or agreed to get messages there. {person} becomes their name${own ? '' : ` and {name} the ${SUBJECT[subject].one}’s own`}. Meta charges you for each message.`}</p>
        </div>
      );
    }
    case 'tell_webhooks': return <p className="text-sm text-muted-foreground">Every webhook that listens for “{WEBHOOK_EVENTS['workflow.step'].label}” gets this {SUBJECT[subject].one}. Add one in Settings, API and webhooks.</p>;
    case 'if': {
      const fields = WORKFLOW_FIELDS[subject];
      const ops = WORKFLOW_OPS.filter((o) => fields[s.field] === 'number' || (o !== 'more' && o !== 'less'));
      return (
        <div className="grid min-w-0 gap-4">
          {row(<>
            <Field label="If" htmlFor={id('f')}><NativeSelect id={id('f')} value={s.field} onChange={(e) => set({ field: e.target.value, ...((s.op === 'more' || s.op === 'less') && fields[e.target.value] !== 'number' && { op: 'is' as const }) })}>{Object.keys(fields).map((f) => <option key={f} value={f}>{FIELD[f]}</option>)}</NativeSelect></Field>
            <Field label="Compare" htmlFor={id('c')}><NativeSelect id={id('c')} value={s.op} onChange={(e) => set({ op: e.target.value as WorkflowOp })}>{ops.map((o) => <option key={o} value={o}>{OP[o]}</option>)}</NativeSelect></Field>
            {s.op !== 'set' && s.op !== 'not_set' && <Field label="With" htmlFor={id('v')}><Input id={id('v')} maxLength={200} value={s.value} onChange={(e) => set({ value: e.target.value })} /></Field>}
          </>)}
          {(['then', 'else'] as const).map((side) => (
            <div key={side} className="grid min-w-0 gap-2 border-l-2 pl-3">
              <p className="text-sm font-medium">{side === 'then' ? 'If yes' : 'If no'}</p>
              <StepList {...shared} depth={depth + 1} label={side === 'then' ? 'steps if yes' : 'steps if no'} steps={s[side]} onChange={(steps) => set({ [side]: steps })} />
            </div>
          ))}
        </div>
      );
    }
  }
}
