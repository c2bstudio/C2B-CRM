'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRightLeft, Mail, Phone, Trash2, UserRound } from 'lucide-react';
import type { Lead, LeadConversion, Member } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { api, ApiFailure } from '@/lib/api';
import { initials } from '@/lib/initials';
import { errorMessage, SavedNote, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { LeadForm } from '../lead-form';
import { forgetTags, TagPicker } from '../../tags';
import { Timeline } from '../../timeline';
import { StatusBadge } from '../status';
import { FilesPanel } from '../../files-panel';
import { RecordAi } from '../../record-ai';
import { RecordMail } from '../../record-mail';
import { RecordSms } from '../../record-sms';
import { CHANNEL, firstMessage, FollowUpButton } from '../../follow-up';
import { TaskPanel } from '../../task-list';

export default function LeadPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useSession();
  return <LeadView key={`${me.workspace.id}/${id}`} id={id} />;
}

function LeadView({ id }: { id: string }) {
  const { me } = useSession();
  const router = useRouter();
  const canWrite = me.role !== 'viewer';
  const [lead, setLead] = useState<Lead | null>(null);
  /** Tags as last saved by the picker: a details save answering later never brings back older ones. */
  const [tags, setTags] = useState<{ id: string; ids: string[] } | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [saved, setSaved] = useState(0); // bumps on each save, so the form shows the new values
  const [deleting, setDeleting] = useState(false);
  const [converting, setConverting] = useState(false);
  /** Edits in the form not saved yet: converting would use the stored details, so it waits. */
  const [dirty, setDirty] = useState(false);
  useUnloadWarning(dirty);
  /** A save in flight: converting now would use the details from before it. */
  const [saving, setSaving] = useState(false);
  const [scoring, setScoring] = useState(false);
  /** A follow-up in flight: its answer refills the form, so nothing may be typed until then. */
  const [noting, setNoting] = useState(false);
  /** Set after converting here: whether a new contact was made or an existing one linked. */
  const [conversion, setConversion] = useState<boolean | null>(null);
  const here = useRef(true);
  useEffect(() => {
    here.current = true; // again after React's dev-mode remount
    return () => { here.current = false; };
  }, []);

  useEffect(() => {
    let live = true;
    api<Lead>(`/v1/leads/${id}`).then(
      (l) => { if (live) setLead(l); },
      (err) => {
        if (!live) return;
        if (err instanceof ApiFailure && (err.status === 404 || err.status === 400)) setMissing(true);
        else setError(errorMessage(err));
      },
    );
    api<Member[]>('/v1/members').then((m) => { if (live) setMembers(m); }, () => {});
    return () => { live = false; };
  }, [id]);

  async function convert() {
    if (!lead) return;
    setConverting(true);
    setError(null);
    try {
      // Safe to repeat: converting a converted lead returns it as it is.
      const result = await api<LeadConversion>(`/v1/leads/${lead.id}/convert`, { method: 'POST' });
      if (!here.current) return;
      setLead(result.lead);
      setConversion(result.contactCreated);
      setSaved((n) => n + 1);
      setDirty(false);
    } catch (err) {
      if (here.current) setError(errorMessage(err));
    } finally {
      if (here.current) setConverting(false);
    }
  }

  async function remove() {
    if (!lead || !confirm(`Delete the lead ${lead.name}? You can't undo this from here.`)) return;
    setDeleting(true);
    try {
      await api(`/v1/leads/${lead.id}`, { method: 'DELETE' });
      // Use counts on Settings › Tags no longer include it.
      forgetTags();
      if (here.current) router.push('/leads');
    } catch (err) {
      setError(errorMessage(err));
      setDeleting(false);
    }
  }

  const back = <Link href="/leads" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Leads</Link>;

  if (missing) {
    return (
      <div className="grid gap-4">
        {back}
        <Card><CardHeader><CardTitle>Lead not found</CardTitle><CardDescription>It may have been deleted, or it belongs to another workspace.</CardDescription></CardHeader></Card>
      </div>
    );
  }
  if (!lead) {
    return <div className="grid gap-4">{back}{error ? <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert> : <p className="text-sm text-muted-foreground">Loading…</p>}</div>;
  }

  const owner = lead.ownerId ? members.find((m) => m.userId === lead.ownerId)?.name : null;
  const converted = lead.status === 'converted';
  return (
    <div className="grid gap-6">
      {back}
      <header className="flex flex-wrap items-center gap-4">
        <span aria-hidden className="grid size-14 shrink-0 place-items-center rounded-full bg-brand/10 text-lg font-semibold text-brand-strong">{initials(lead.name)}</span>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-semibold">{lead.name}</h1>
          <div className="mt-1 flex flex-wrap gap-2">
            <StatusBadge status={lead.status} />
            {lead.companyName && <Badge variant="secondary">{lead.companyName}</Badge>}
            {lead.source && <Badge variant="secondary">{lead.source}</Badge>}
            {lead.score !== null && <Badge variant="outline">Score {lead.score}</Badge>}
            <Badge variant="outline">{!lead.ownerId ? 'No owner' : owner ? `Owner: ${owner}` : 'Has an owner'}</Badge>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canWrite && !converted && <FollowUpButton who={lead} name={lead.name} message={firstMessage(lead.name, me, lead.details?.service)} disabled={dirty || saving || noting || converting || scoring || deleting}
            onFollowUp={(channel) => {
              setNoting(true);
              setError(null);
              void api<Lead>(`/v1/leads/${lead.id}/follow-up`, { method: 'POST', body: { channel } })
                .then((l) => { if (here.current) { setLead(l); setSaved((n) => n + 1); } }, (err) => { if (here.current) setError(errorMessage(err)); })
                .finally(() => { if (here.current) setNoting(false); });
            }} />}
          {lead.email && <Button variant="outline" asChild><a href={`mailto:${lead.email}`}><Mail /> Email</a></Button>}
          {lead.phone && <Button variant="outline" asChild><a href={`tel:${lead.phone}`}><Phone /> Call</a></Button>}
        </div>
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}
      {conversion !== null && lead.contactId && (
        <Alert>
          {/* False also comes back when the lead was converted already (a retry), so it says only what is sure. */}
          <AlertTitle>{conversion ? 'Converted into a new contact' : 'This lead is linked to a contact'}</AlertTitle>
          <AlertDescription>
            {conversion ? 'The lead’s details are now a contact.' : 'No new contact was made.'}{' '}
            <Link href={`/contacts/${lead.contactId}`} className="font-medium underline">Open the contact</Link>
          </AlertDescription>
        </Alert>
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_18rem]">
        <div className="grid content-start gap-6">
        <Card>
          <CardHeader>
            <CardTitle>Details</CardTitle>
            <CardDescription>{canWrite ? 'Edit and save; everyone in the workspace sees the change.' : 'You can view leads; ask an admin for edit access.'}</CardDescription>
          </CardHeader>
          <CardContent>
            <LeadForm
              key={saved}
              lead={lead}
              members={members}
              disabled={!canWrite || noting || converting || scoring || deleting}
              submitLabel="Save changes"
              onDirty={() => setDirty(true)}
              onSubmit={async (data) => {
                setSaving(true);
                let next: Lead;
                try {
                  next = await api<Lead>(`/v1/leads/${lead.id}`, { method: 'PATCH', body: data });
                } finally {
                  if (here.current) setSaving(false);
                }
                if (!here.current) return;
                setLead(next);
                setSaved((n) => n + 1);
                setDirty(false);
              }}
            >
              <SavedNote show={saved > 0 && conversion === null} />
            </LeadForm>
          </CardContent>
        </Card>
        <FormAnswers lead={lead} />
        </div>

        <div className="grid content-start gap-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">{converted ? 'Converted' : 'Convert to contact'}</CardTitle>
              <CardDescription>
                {converted
                  ? `On ${new Date(lead.convertedAt!).toLocaleDateString()}.`
                  : 'Makes a contact from this lead, or links the contact that already has its email or phone.'}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {converted
                ? (lead.contactId
                  ? <Button variant="outline" asChild><Link href={`/contacts/${lead.contactId}`}><UserRound /> Open contact</Link></Button>
                  : <p className="text-sm text-muted-foreground">The contact has since been removed.</p>)
                : canWrite && (
                  <div className="grid gap-2">
                    <Button onClick={() => void convert()} disabled={converting || dirty || saving || noting || scoring || deleting} className="justify-self-start">
                      <ArrowRightLeft /> {converting ? 'Converting…' : 'Convert'}
                    </Button>
                    {dirty && <p className="text-xs text-muted-foreground">Save your changes first, so the contact gets them.</p>}
                  </div>
                )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-base">Tags</CardTitle></CardHeader>
            <CardContent>
              <TagPicker entity="lead" recordId={lead.id} value={tags?.id === lead.id ? tags.ids : lead.tags} disabled={!canWrite || deleting}
                onChange={(ids) => setTags({ id: lead.id, ids })} />
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-base">Record</CardTitle></CardHeader>
            <CardContent>
              <dl className="grid gap-2 text-sm">
                <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Added</dt><dd>{new Date(lead.createdAt).toLocaleDateString()}</dd></div>
                {lead.followedUpAt && <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Last follow-up</dt><dd>{CHANNEL[lead.followedUpVia!].label}, {new Date(lead.followedUpAt).toLocaleDateString()}</dd></div>}
                <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Last updated</dt><dd>{new Date(lead.updatedAt).toLocaleDateString()}</dd></div>
              </dl>
            </CardContent>
          </Card>
          {canWrite && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Delete lead</CardTitle>
                <CardDescription>Removes {lead.name} from this workspace. A contact made from it stays.</CardDescription>
              </CardHeader>
              <CardContent>
                <Button variant="destructive" onClick={() => void remove()} disabled={deleting || saving || noting || converting || scoring}><Trash2 /> {deleting ? 'Deleting…' : 'Delete'}</Button>
              </CardContent>
            </Card>
          )}
        </div>
      </div>

      <RecordAi key={`ai/${lead.id}`} about="lead" id={lead.id} canWrite={canWrite} blocked={dirty || saving || noting || converting || deleting} onScore={async (score) => {
        setScoring(true);
        try {
          const next = await api<Lead>(`/v1/leads/${lead.id}`, { method: 'PATCH', body: { score } });
          if (!here.current) return;
          setLead(next);
          setSaved((n) => n + 1);
        } finally { if (here.current) setScoring(false); }
      }} />
      <TaskPanel key={`tasks/${lead.id}`} entity="lead" recordId={lead.id} canWrite={canWrite} />
      <RecordMail key={`mail/${lead.id}`} entity="lead" recordId={lead.id} name={lead.name} email={lead.email} phone={lead.phone} canWrite={canWrite} />
      <RecordSms key={`sms/${lead.id}`} entity="lead" recordId={lead.id} name={lead.name} phone={lead.phone} canWrite={canWrite} />
      <FilesPanel key={`files/${lead.id}`} entity="lead" recordId={lead.id} canWrite={canWrite} />
      <Timeline key={lead.id} entity="lead" recordId={lead.id} members={members} canWrite={canWrite} changes={saved} />
    </div>
  );
}

const ANSWERS: [keyof Lead['details'], string][] = [
  ['service', 'Service'], ['budget', 'Budget'], ['timeline', 'Timeline'], ['websiteUrl', 'Their website'],
  ['scheduledSlot', 'Booked call'], ['phoneAsTyped', 'Phone as typed'], ['rating', 'Form rating'],
];
const SOURCES: [string, string][] = [
  ['utm_source', 'Source'], ['utm_medium', 'Medium'], ['utm_campaign', 'Campaign'], ['utm_term', 'Term'], ['referrer', 'Referrer'], ['landingPage', 'Landing page'],
];

/** What the enquiry form said and where the visitor came from; only for leads sent in. */
function FormAnswers({ lead }: { lead: Lead }) {
  const d = lead.details ?? {};
  const answers = ANSWERS.filter(([k]) => d[k] || (k === 'scheduledSlot' && d.scheduledStart));
  const sources = SOURCES.filter(([k]) => lead.utm?.[k]);
  if (!answers.length && !sources.length && !d.message) return null;
  const row = (label: string, value: string) => (
    <div key={label} className="grid gap-0.5 sm:grid-cols-[9rem_1fr] sm:gap-2"><dt className="text-muted-foreground">{label}</dt><dd className="break-words">{value}</dd></div>
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">From the enquiry form</CardTitle>
        <CardDescription>What they sent. It stays as it arrived; edit the details above.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4 text-sm">
        {d.message && <p className="whitespace-pre-wrap rounded-md bg-muted/50 p-3">{d.message}</p>}
        {answers.length > 0 && (
          <dl className="grid gap-2">
            {answers.map(([k, label]) => row(label, k === 'scheduledSlot' && d.scheduledStart
              ? [d.scheduledSlot, `(${new Date(d.scheduledStart).toLocaleString()})`].filter(Boolean).join(' ')
              : d[k]!))}
          </dl>
        )}
        {sources.length > 0 && (
          <dl className="grid gap-2 border-t pt-3">
            {sources.map(([k, label]) => row(label, lead.utm[k]!))}
          </dl>
        )}
      </CardContent>
    </Card>
  );
}
