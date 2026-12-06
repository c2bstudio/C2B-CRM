'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Check, Copy, UserPlus } from 'lucide-react';
import { createInvitationInput, type CreatedInvitation, type Invitation, type Member, type Role } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api, ApiFailure } from '@/lib/api';
import { useSession } from '@/lib/session';

const ROLE_HELP: Record<Role, string> = {
  owner: 'Everything, including billing and ownership',
  admin: 'Manages members and settings',
  member: 'Works with contacts, deals and the inbox',
  viewer: 'Read-only',
};

const message = (err: unknown) => (err instanceof ApiFailure ? err.message : 'Could not reach the server');

export default function MembersPage() {
  const { me, refresh } = useSession();
  const manage = me.role === 'owner' || me.role === 'admin';
  const [members, setMembers] = useState<Member[]>([]);
  const [invites, setInvites] = useState<Invitation[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setMembers(await api<Member[]>('/v1/members'));
      if (manage) setInvites(await api<Invitation[]>('/v1/invitations'));
    } catch (err) {
      setError(message(err));
    }
  }, [manage]);
  useEffect(() => { void load(); }, [load]);

  async function changeRole(userId: string, role: Role) {
    setError(null);
    try {
      await api(`/v1/members/${userId}`, { method: 'PATCH', body: { role } });
      if (userId === me.user.id) {
        // New role, new permissions: the refreshed session reloads the page's
        // data (load depends on it); only the member list is fetched here.
        await refresh();
        setMembers(await api<Member[]>('/v1/members'));
      } else {
        await load();
      }
    } catch (err) {
      setError(message(err));
      await load();
    }
  }

  async function remove(m: Member) {
    const self = m.userId === me.user.id;
    if (!confirm(self ? `Leave ${me.workspace.name}?` : `Remove ${m.name} from ${me.workspace.name}? They are signed out of it at once.`)) return;
    setError(null);
    try {
      await api(`/v1/members/${m.userId}`, { method: 'DELETE' });
      if (self) window.location.assign('/sign-in');
      else await load();
    } catch (err) {
      setError(message(err));
    }
  }

  async function revoke(id: string) {
    await api(`/v1/invitations/${id}`, { method: 'DELETE' }).catch((err) => setError(message(err)));
    await load();
  }

  /** What this user may set another member to. Mirrors the API and database rules. */
  const options = (m: Member): Role[] => {
    if (me.role === 'owner') return ['owner', 'admin', 'member', 'viewer'];
    if (me.role === 'admin' && m.role !== 'owner') return ['admin', 'member', 'viewer'];
    return [m.role];
  };

  return (
    <div className="grid gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Members</h1>
        <p className="text-sm text-muted-foreground">People who can sign in to {me.workspace.name}.</p>
      </div>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}

      {manage && <InviteCard onInvited={load} />}

      <Card className="py-2">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Two-factor</TableHead>
              <TableHead className="text-right"><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {members.map((m) => {
              const choices = options(m);
              return (
                <TableRow key={m.userId}>
                  <TableCell>
                    <div className="font-medium">{m.name}{m.userId === me.user.id && <span className="text-muted-foreground"> (you)</span>}</div>
                    <div className="text-xs text-muted-foreground">{m.email}</div>
                  </TableCell>
                  <TableCell className="w-40">
                    {choices.length > 1 ? (
                      <NativeSelect aria-label={`Role for ${m.name}`} value={m.role} onChange={(e) => void changeRole(m.userId, e.target.value as Role)}>
                        {choices.map((r) => <option key={r} value={r}>{r[0]!.toUpperCase() + r.slice(1)}</option>)}
                      </NativeSelect>
                    ) : (
                      <Badge variant="secondary" className="capitalize">{m.role}</Badge>
                    )}
                  </TableCell>
                  <TableCell>{m.mfaEnabled ? <Badge variant="success">On</Badge> : <Badge variant="outline">Off</Badge>}</TableCell>
                  <TableCell className="text-right">
                    {(m.userId === me.user.id || choices.length > 1) && (
                      <Button variant="ghost" size="sm" onClick={() => void remove(m)}>
                        {m.userId === me.user.id ? 'Leave' : 'Remove'}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Card>

      {manage && invites.length > 0 && (
        <Card className="py-2">
          <CardHeader className="pt-4"><CardTitle className="text-base">Pending invitations</CardTitle></CardHeader>
          <Table>
            <TableBody>
              {invites.map((i) => (
                <TableRow key={i.id}>
                  <TableCell>{i.email}</TableCell>
                  <TableCell><Badge variant="secondary" className="capitalize">{i.role}</Badge></TableCell>
                  <TableCell className="text-xs text-muted-foreground">Expires {new Date(i.expiresAt).toLocaleDateString()}</TableCell>
                  <TableCell className="text-right"><Button variant="ghost" size="sm" onClick={() => void revoke(i.id)}>Revoke</Button></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}

function InviteCard({ onInvited }: { onInvited: () => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<CreatedInvitation | null>(null);
  const [copied, setCopied] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const form = e.currentTarget;
    const parsed = createInvitationInput.safeParse(Object.fromEntries(new FormData(form)));
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the form');
    setBusy(true);
    try {
      setCreated(await api<CreatedInvitation>('/v1/invitations', { method: 'POST', body: parsed.data }));
      setCopied(false);
      form.reset();
      await onInvited();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!created) return;
    await navigator.clipboard.writeText(created.inviteUrl);
    setCopied(true);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><UserPlus className="size-4" /> Invite a colleague</CardTitle>
        <CardDescription>They get a link that works once, for 7 days, and only for this email.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <form method="post" onSubmit={onSubmit} noValidate className="grid items-end gap-3 sm:grid-cols-[1fr_11rem_auto]">
          <Field label="Email" htmlFor="invite-email"><Input id="invite-email" name="email" type="email" autoComplete="off" placeholder="name@company.com" /></Field>
          <Field label="Role" htmlFor="invite-role">
            <NativeSelect id="invite-role" name="role" defaultValue="member">
              {(['admin', 'member', 'viewer'] as const).map((r) => <option key={r} value={r} title={ROLE_HELP[r]}>{r[0]!.toUpperCase() + r.slice(1)}</option>)}
            </NativeSelect>
          </Field>
          <Button type="submit" disabled={busy}>{busy ? 'Inviting…' : 'Create invite'}</Button>
        </form>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {created && (
          <Alert>
            <AlertTitle>Invite link for {created.invitation.email}</AlertTitle>
            <AlertDescription className="grid gap-2">
              <span>Send this link yourself for now; invitation emails arrive with the email sprint. It is shown only once.</span>
              <div className="flex gap-2">
                <Input readOnly value={created.inviteUrl} onFocus={(e) => e.currentTarget.select()} className="font-mono text-xs" aria-label="Invite link" />
                <Button type="button" variant="outline" onClick={() => void copy()}>{copied ? <Check /> : <Copy />}{copied ? 'Copied' : 'Copy'}</Button>
              </div>
            </AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  );
}
