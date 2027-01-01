'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Plus } from 'lucide-react';
import type { Form } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Input } from '@c2b/ui/input';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { LoadingRows } from '../../loading-parts';

/** Settings › Forms: everyone sees them; owners and admins build them. */
export default function FormsPage() {
  const { me } = useSession();
  return <Forms key={me.workspace.id} canManage={me.role === 'owner' || me.role === 'admin'} />;
}

function Forms({ canManage }: { canManage: boolean }) {
  const router = useRouter();
  const [forms, setForms] = useState<Form[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  /** The same name tried again keeps its id, so a lost answer never makes a second form. */
  const tried = useRef({ name: '', id: '' });

  useEffect(() => {
    let live = true;
    api<Form[]>('/v1/forms').then((f) => { if (live) setForms(f); }, (err) => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, []);

  async function add(e: FormEvent) {
    e.preventDefault();
    const clean = name.trim();
    if (!clean || busy) return;
    setBusy(true);
    setError(null);
    if (tried.current.name !== clean) tried.current = { name: clean, id: uuidv7() };
    try {
      const made = await api<Form>('/v1/forms', { method: 'POST', body: { id: tried.current.id, name: clean } });
      router.push(`/settings/forms/${made.id}`);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Forms</h1>
        <p className="text-sm text-muted-foreground">Put a form on any website. Everything sent through it becomes a lead.</p>
      </header>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {canManage && (
        <form onSubmit={add} className="flex flex-wrap items-center gap-2">
          <Input aria-label="New form name" placeholder="New form, such as Contact us" value={name} maxLength={100} disabled={busy} onChange={(e) => setName(e.target.value)} className="w-full sm:w-72" />
          <Button type="submit" disabled={busy || !name.trim()}><Plus /> Add form</Button>
        </form>
      )}
      <Card className="gap-0 py-0">
        {!forms && !error && <LoadingRows label="Loading forms…" />}
        {forms?.length === 0 && <p className="p-8 text-center text-sm text-muted-foreground">No forms yet.{canManage && ' Name the first one above.'}</p>}
        {!!forms?.length && (
          <ul className="divide-y">
            {forms.map((f) => (
              <li key={f.id}>
                <Link href={`/settings/forms/${f.id}`} className="flex flex-wrap items-center justify-between gap-2 p-4 hover:bg-muted/50">
                  <span className="flex min-w-0 items-center gap-2 font-medium"><span className="truncate">{f.name}</span>{f.archived && <Badge variant="outline">Archived</Badge>}</span>
                  <span className="text-sm text-muted-foreground">
                    {f.submissions === 1 ? '1 lead' : `${f.submissions} leads`}{f.lastSubmissionAt && ` · last ${new Date(f.lastSubmissionAt).toLocaleDateString()}`}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
