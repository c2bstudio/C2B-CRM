'use client';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Badge } from '@c2b/ui/badge';
import { useSession } from '@/lib/session';

/** Phase 0 home. The real dashboard arrives in Sprint 1. */
export default function Home() {
  const { me } = useSession();
  return (
    <div className="grid gap-6">
      <div>
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-brand-strong">{me.workspace.name}</p>
        <h1 className="mt-2 text-3xl font-semibold">Welcome, {me.user.name}</h1>
      </div>
      <Card className="max-w-lg">
        <CardHeader>
          <CardTitle>Your account</CardTitle>
          <CardDescription>Contacts, pipelines and the inbox arrive in the first sprints.</CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
            <dt className="text-muted-foreground">Email</dt><dd>{me.user.email}</dd>
            <dt className="text-muted-foreground">Role</dt><dd><Badge variant="secondary" className="capitalize">{me.role}</Badge></dd>
            <dt className="text-muted-foreground">Two-factor</dt>
            <dd>{me.mfaEnabled ? <Badge variant="success">On</Badge> : <Badge variant="outline">Off</Badge>}</dd>
          </dl>
        </CardContent>
      </Card>
    </div>
  );
}
