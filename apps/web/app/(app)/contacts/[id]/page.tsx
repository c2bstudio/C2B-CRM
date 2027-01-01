'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Mail, Phone, Trash2 } from 'lucide-react';
import type { Company, Contact, Member } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { api, ApiFailure } from '@/lib/api';
import { initials } from '@/lib/initials';
import { errorMessage, SavedNote, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { ContactForm } from '../contact-form';
import { forgetTags, TagPicker } from '../../tags';
import { Timeline } from '../../timeline';
import { FilesPanel } from '../../files-panel';
import { RecordAi } from '../../record-ai';
import { FollowUpButton } from '../../follow-up';
import { RecordMail } from '../../record-mail';
import { RecordSms } from '../../record-sms';
import { TaskPanel } from '../../task-list';
import { PortalAccessCard } from '../../portal-access';
import { JourneyCard } from './journey';

export default function ContactPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useSession();
  return <ContactView key={`${me.workspace.id}/${id}`} id={id} />;
}

function ContactView({ id }: { id: string }) {
  const { me } = useSession();
  const router = useRouter();
  const canWrite = me.role !== 'viewer';
  const [contact, setContact] = useState<Contact | null>(null);
  /** Tags as last saved by the picker: a details save answering later never brings back older ones. */
  const [tags, setTags] = useState<{ id: string; ids: string[] } | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [companyName, setCompanyName] = useState<string | null>(null);
  const [saved, setSaved] = useState(0); // bumps on each save, so the form shows the new values
  const [dirty, setDirty] = useState(false);
  useUnloadWarning(dirty);
  const [moved, setMoved] = useState(0); // bumps when portal access changes, for the progress line
  const [deleting, setDeleting] = useState(false);
  // False once the user has left this page: a late delete must not pull them back to the list.
  const here = useRef(true);
  useEffect(() => {
    here.current = true; // again after React's dev-mode remount
    return () => { here.current = false; };
  }, []);

  useEffect(() => {
    let live = true;
    api<Contact>(`/v1/contacts/${id}`).then(
      (c) => { if (live) setContact(c); },
      (err) => {
        if (!live) return;
        // A bad or unknown id, or one from another workspace: all the same to the user.
        if (err instanceof ApiFailure && (err.status === 404 || err.status === 400)) setMissing(true);
        else setError(errorMessage(err));
      },
    );
    api<Member[]>('/v1/members').then((m) => { if (live) setMembers(m); }, () => {});
    return () => { live = false; };
  }, [id]);

  const companyId = contact?.companyId ?? null;
  useEffect(() => {
    setCompanyName(null);
    if (!companyId) return;
    let live = true;
    api<Company>(`/v1/companies/${companyId}`).then((c) => { if (live) setCompanyName(c.name); }, () => {});
    return () => { live = false; };
  }, [companyId]);

  async function remove() {
    if (!contact || !confirm(`Delete ${contact.name}? You can't undo this from here.`)) return;
    setDeleting(true);
    try {
      await api(`/v1/contacts/${contact.id}`, { method: 'DELETE' });
      // Use counts on Settings › Tags no longer include it.
      forgetTags();
      if (here.current) router.push('/contacts');
    } catch (err) {
      setError(errorMessage(err));
      setDeleting(false);
    }
  }

  const back = <Link href="/contacts" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Contacts</Link>;

  if (missing) {
    return (
      <div className="grid gap-4">
        {back}
        <Card><CardHeader><CardTitle>Contact not found</CardTitle><CardDescription>It may have been deleted, or it belongs to another workspace.</CardDescription></CardHeader></Card>
      </div>
    );
  }
  if (!contact) {
    return <div className="grid gap-4">{back}{error ? <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert> : <p className="text-sm text-muted-foreground">Loading…</p>}</div>;
  }

  const owner = contact.ownerId ? members.find((m) => m.userId === contact.ownerId)?.name : null;
  return (
    <div className="grid gap-6">
      {back}
      <header className="flex flex-wrap items-center gap-4">
        <span aria-hidden className="grid size-14 shrink-0 place-items-center rounded-full bg-brand/10 text-lg font-semibold text-brand-strong">{initials(contact.name)}</span>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-semibold">{contact.name}</h1>
          <div className="mt-1 flex flex-wrap gap-2">
            {contact.companyId && (
              <Link href={`/companies/${contact.companyId}`} className="rounded-md hover:underline">
                <Badge variant="secondary">{companyName ?? 'Company'}</Badge>
              </Link>
            )}
            {contact.source && <Badge variant="secondary">{contact.source}</Badge>}
            <Badge variant="outline">{!contact.ownerId ? 'No owner' : owner ? `Owner: ${owner}` : 'Has an owner'}</Badge>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <FollowUpButton who={contact} name={contact.name} message={`Hi ${contact.name.split(/\s+/)[0]}, `} onFollowUp={() => {}} />
          {contact.email && <Button variant="outline" asChild><a href={`mailto:${contact.email}`}><Mail /> Email</a></Button>}
          {contact.phone && <Button variant="outline" asChild><a href={`tel:${contact.phone}`}><Phone /> Call</a></Button>}
        </div>
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}

      <JourneyCard contactId={contact.id} canWrite={canWrite} version={moved + saved} />

      <div className="grid gap-6 lg:grid-cols-[1fr_18rem]">
        <Card>
          <CardHeader>
            <CardTitle>Details</CardTitle>
            <CardDescription>{canWrite ? 'Edit and save; everyone in the workspace sees the change.' : 'You can view contacts; ask an admin for edit access.'}</CardDescription>
          </CardHeader>
          <CardContent>
            <ContactForm
              key={saved}
              contact={contact}
              members={members}
              disabled={!canWrite || deleting}
              submitLabel="Save changes"
              onDirty={() => setDirty(true)}
              onSubmit={async (data) => {
                setContact(await api<Contact>(`/v1/contacts/${contact.id}`, { method: 'PATCH', body: data }));
                setSaved((n) => n + 1);
                setDirty(false);
              }}
            >
              <SavedNote show={saved > 0} />
            </ContactForm>
          </CardContent>
        </Card>

        <div className="grid content-start gap-6">
          <Card>
            <CardHeader><CardTitle className="text-base">Tags</CardTitle></CardHeader>
            <CardContent>
              <TagPicker entity="contact" recordId={contact.id} value={tags?.id === contact.id ? tags.ids : contact.tags} disabled={!canWrite || deleting}
                onChange={(ids) => setTags({ id: contact.id, ids })} />
            </CardContent>
          </Card>
          <div id="portal" className="scroll-mt-20"><PortalAccessCard key={`${contact.id}/${contact.email}`} contactId={contact.id} email={contact.email} canWrite={canWrite} onChange={() => setMoved((n) => n + 1)} /></div>
          <Card>
            <CardHeader><CardTitle className="text-base">Record</CardTitle></CardHeader>
            <CardContent>
              <dl className="grid gap-2 text-sm">
                <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Added</dt><dd>{new Date(contact.createdAt).toLocaleDateString()}</dd></div>
                <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Last updated</dt><dd>{new Date(contact.updatedAt).toLocaleDateString()}</dd></div>
              </dl>
            </CardContent>
          </Card>
          {canWrite && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Delete contact</CardTitle>
                <CardDescription>Removes {contact.name} from this workspace.</CardDescription>
              </CardHeader>
              <CardContent>
                <Button variant="destructive" onClick={() => void remove()} disabled={deleting}><Trash2 /> {deleting ? 'Deleting…' : 'Delete'}</Button>
              </CardContent>
            </Card>
          )}
        </div>
      </div>

      <RecordAi key={`ai/${contact.id}`} about="contact" id={contact.id} canWrite={canWrite} />
      <TaskPanel key={`tasks/${contact.id}`} entity="contact" recordId={contact.id} canWrite={canWrite} />
      <RecordMail key={`mail/${contact.id}`} entity="contact" recordId={contact.id} name={contact.name} email={contact.email} phone={contact.phone} canWrite={canWrite} />
      <RecordSms key={`sms/${contact.id}`} entity="contact" recordId={contact.id} name={contact.name} phone={contact.phone} canWrite={canWrite} />
      <FilesPanel key={`files/${contact.id}`} entity="contact" recordId={contact.id} canWrite={canWrite} />
      <Timeline key={contact.id} entity="contact" recordId={contact.id} members={members} canWrite={canWrite} changes={saved} />
    </div>
  );
}
