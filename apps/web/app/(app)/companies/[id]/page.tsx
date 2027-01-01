'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Globe, Phone, Trash2 } from 'lucide-react';
import type { Company, Member } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { api, ApiFailure } from '@/lib/api';
import { initials } from '@/lib/initials';
import { errorMessage, SavedNote, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { CompanyForm } from '../company-form';
import { forgetTags, TagPicker } from '../../tags';
import { Timeline } from '../../timeline';
import { FilesPanel } from '../../files-panel';
import { TaskPanel } from '../../task-list';

export default function CompanyPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useSession();
  return <CompanyView key={`${me.workspace.id}/${id}`} id={id} />;
}

function CompanyView({ id }: { id: string }) {
  const { me } = useSession();
  const router = useRouter();
  const canWrite = me.role !== 'viewer';
  const [company, setCompany] = useState<Company | null>(null);
  /** Tags as last saved by the picker: a details save answering later never brings back older ones. */
  const [tags, setTags] = useState<{ id: string; ids: string[] } | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [saved, setSaved] = useState(0); // bumps on each save, so the form shows the new values
  const [dirty, setDirty] = useState(false);
  useUnloadWarning(dirty);
  const [deleting, setDeleting] = useState(false);
  // False once the user has left this page: a late delete must not pull them back to the list.
  const here = useRef(true);
  useEffect(() => {
    here.current = true; // again after React's dev-mode remount
    return () => { here.current = false; };
  }, []);

  useEffect(() => {
    let live = true;
    api<Company>(`/v1/companies/${id}`).then(
      (c) => { if (live) setCompany(c); },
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

  async function remove() {
    if (!company || !confirm(`Delete ${company.name}? Its contacts stay, without the link. You can't undo this from here.`)) return;
    setDeleting(true);
    try {
      await api(`/v1/companies/${company.id}`, { method: 'DELETE' });
      // Use counts on Settings › Tags no longer include it.
      forgetTags();
      if (here.current) router.push('/companies');
    } catch (err) {
      setError(errorMessage(err));
      setDeleting(false);
    }
  }

  const back = <Link href="/companies" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Companies</Link>;

  if (missing) {
    return (
      <div className="grid gap-4">
        {back}
        <Card><CardHeader><CardTitle>Company not found</CardTitle><CardDescription>It may have been deleted, or it belongs to another workspace.</CardDescription></CardHeader></Card>
      </div>
    );
  }
  if (!company) {
    return <div className="grid gap-4">{back}{error ? <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert> : <p className="text-sm text-muted-foreground">Loading…</p>}</div>;
  }

  const owner = company.ownerId ? members.find((m) => m.userId === company.ownerId)?.name : null;
  return (
    <div className="grid gap-6">
      {back}
      <header className="flex flex-wrap items-center gap-4">
        <span aria-hidden className="grid size-14 shrink-0 place-items-center rounded-lg bg-brand/10 text-lg font-semibold text-brand-strong">{initials(company.name)}</span>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-semibold">{company.name}</h1>
          <div className="mt-1 flex flex-wrap gap-2">
            {company.gstin && <Badge variant="secondary">GSTIN {company.gstin}</Badge>}
            <Badge variant="outline">{!company.ownerId ? 'No owner' : owner ? `Owner: ${owner}` : 'Has an owner'}</Badge>
          </div>
        </div>
        <div className="flex gap-2">
          {company.domain && <Button variant="outline" asChild><a href={`https://${company.domain}`} target="_blank" rel="noopener noreferrer"><Globe /> Website</a></Button>}
          {company.phone && <Button variant="outline" asChild><a href={`tel:${company.phone}`}><Phone /> Call</a></Button>}
        </div>
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}

      <div className="grid gap-6 lg:grid-cols-[1fr_18rem]">
        <Card>
          <CardHeader>
            <CardTitle>Details</CardTitle>
            <CardDescription>{canWrite ? 'Edit and save; everyone in the workspace sees the change.' : 'You can view companies; ask an admin for edit access.'}</CardDescription>
          </CardHeader>
          <CardContent>
            <CompanyForm
              key={saved}
              company={company}
              members={members}
              disabled={!canWrite || deleting}
              submitLabel="Save changes"
              onDirty={() => setDirty(true)}
              onSubmit={async (data) => {
                setCompany(await api<Company>(`/v1/companies/${company.id}`, { method: 'PATCH', body: data }));
                setSaved((n) => n + 1);
                setDirty(false);
              }}
            >
              <SavedNote show={saved > 0} />
            </CompanyForm>
          </CardContent>
        </Card>

        <div className="grid content-start gap-6">
          <Card>
            <CardHeader><CardTitle className="text-base">Tags</CardTitle></CardHeader>
            <CardContent>
              <TagPicker entity="company" recordId={company.id} value={tags?.id === company.id ? tags.ids : company.tags} disabled={!canWrite || deleting}
                onChange={(ids) => setTags({ id: company.id, ids })} />
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-base">Record</CardTitle></CardHeader>
            <CardContent>
              <dl className="grid gap-2 text-sm">
                <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Contacts</dt><dd className="tabular-nums">{company.contactCount}</dd></div>
                <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Added</dt><dd>{new Date(company.createdAt).toLocaleDateString()}</dd></div>
                <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Last updated</dt><dd>{new Date(company.updatedAt).toLocaleDateString()}</dd></div>
              </dl>
            </CardContent>
          </Card>
          {canWrite && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Delete company</CardTitle>
                <CardDescription>Removes {company.name}; its contacts stay, without the link.</CardDescription>
              </CardHeader>
              <CardContent>
                <Button variant="destructive" onClick={() => void remove()} disabled={deleting}><Trash2 /> {deleting ? 'Deleting…' : 'Delete'}</Button>
              </CardContent>
            </Card>
          )}
        </div>
      </div>

      <TaskPanel key={`tasks/${company.id}`} entity="company" recordId={company.id} canWrite={canWrite} />
      <FilesPanel key={`files/${company.id}`} entity="company" recordId={company.id} canWrite={canWrite} />
      <Timeline key={company.id} entity="company" recordId={company.id} members={members} canWrite={canWrite} changes={saved} />
    </div>
  );
}
