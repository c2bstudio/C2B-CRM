'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Copy, MailPlus, Search, ShieldCheck, ShieldOff, UserPlus } from 'lucide-react';
import { createInvitationInput, type CreatedInvitation, type Invitation, type Member, type Role } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { cn } from '@c2b/ui/utils';
import { api, ApiFailure } from '@/lib/api';
import { initials } from '@/lib/initials';
import { useNow } from '@/lib/save';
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
  const [loaded, setLoaded] = useState(false);
  const [query, setQuery] = useState('');
  const now = useNow(); // "last active" and invitation expiry are relative

  /** Bumped by every load; older answers are dropped. */
  const gen = useRef(0);
  const memberGen = useRef(0);
  const load = useCallback(async (clearError = false) => {
    const g = ++gen.current;
    const mg = ++memberGen.current;
    try {
      const [people, invited] = await Promise.allSettled([api<Member[]>('/v1/members'), manage ? api<Invitation[]>('/v1/invitations') : Promise.resolve(null)]);
      if (g !== gen.current) return;
      if (people.status === 'fulfilled' && mg === memberGen.current) setMembers(people.value);
      if (invited.status === 'fulfilled' && invited.value) setInvites(invited.value);
      const firstErr = people.status === 'rejected' ? people.reason : invited.status === 'rejected' ? invited.reason : null;
      if (firstErr) setError(message(firstErr));
      else if (clearError) setError(null);
    } finally {
      if (g === gen.current) setLoaded(true);
    }
  }, [manage]);
  useEffect(() => { void load(true); }, [load]);

  async function changeRole(userId: string, role: Role) {
    setError(null);
    try {
      await api(`/v1/members/${userId}`, { method: 'PATCH', body: { role } });
      if (userId === me.user.id) {
        // New role, new permissions: the refreshed session reloads the page's
        // data (load depends on it); use a separate counter so a pending invitation refresh is not discarded.
        await refresh();
        const mg = ++memberGen.current;
        const people = await api<Member[]>('/v1/members');
        if (mg === memberGen.current) setMembers(people);
      } else {
        await load(true);
      }
    } catch (err) {
      setError(message(err));
      await load(false);
    }
  }

  async function remove(m: Member) {
    const self = m.userId === me.user.id;
    if (!confirm(self ? `Leave ${me.workspace.name}? API keys and webhooks you set up stop working.` : `Remove ${m.name} from ${me.workspace.name}? They are signed out of it at once, and API keys and webhooks they set up stop working.`)) return;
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

  const q = query.trim().toLowerCase();
  const shown = q ? members.filter((m) => [m.name, m.email, m.jobTitle ?? '', m.role].some((v) => v.toLowerCase().includes(q))) : members;
  const secured = members.filter((m) => m.mfaEnabled).length;

  return (
    <div className="grid gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Team</h1>
          <p className="text-sm text-muted-foreground">People who can sign in to {me.workspace.name}, and what each may do.</p>
        </div>
        {members.length > 0 && (
          <div className="flex flex-wrap gap-2 text-sm">
            <Badge variant="secondary">{members.length} {members.length === 1 ? 'member' : 'members'}</Badge>
            <Badge variant={secured === members.length ? 'success' : 'outline'}>{secured} of {members.length} use two-factor</Badge>
            {manage && invites.length > 0 && <Badge variant="outline">{invites.length} pending</Badge>}
          </div>
        )}
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}

      {manage && <InviteCard onInvited={load} />}

      <Card className="gap-0 py-0">
        <div className="flex items-center gap-2 border-b p-3">
          <Search className="size-4 text-muted-foreground" aria-hidden />
          <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name, email, title or role"
            aria-label="Search members" className="h-8" />
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Member</TableHead>
              <TableHead>Role</TableHead>
              <TableHead className="hidden sm:table-cell">Two-factor</TableHead>
              <TableHead className="hidden md:table-cell">Last active</TableHead>
              <TableHead className="text-right"><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {!loaded && <TableRow><TableCell colSpan={5} className="py-8 text-center text-sm text-muted-foreground">Loading the team…</TableCell></TableRow>}
            {loaded && shown.length === 0 && (
              <TableRow><TableCell colSpan={5} className="py-8 text-center text-sm text-muted-foreground">No one matches “{query.trim()}”.</TableCell></TableRow>
            )}
            {shown.map((m) => {
              const choices = options(m);
              const you = m.userId === me.user.id;
              return (
                <TableRow key={m.userId}>
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-full bg-brand/10 text-sm font-semibold text-brand-strong">{initials(m.name)}</span>
                      <div className="min-w-0">
                        <div className="truncate font-medium">{m.name}{you && <span className="font-normal text-muted-foreground"> (you)</span>}</div>
                        <div className="truncate text-xs text-muted-foreground">{m.jobTitle ? `${m.jobTitle} · ${m.email}` : m.email}</div>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="w-40">
                    {choices.length > 1 ? (
                      <NativeSelect aria-label={`Role for ${m.name}`} value={m.role} title={ROLE_HELP[m.role]} onChange={(e) => void changeRole(m.userId, e.target.value as Role)}>
                        {choices.map((r) => <option key={r} value={r}>{label(r)}</option>)}
                      </NativeSelect>
                    ) : (
                      <Badge variant="secondary" title={ROLE_HELP[m.role]}>{label(m.role)}</Badge>
                    )}
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">
                    {m.mfaEnabled
                      ? <Badge variant="success"><ShieldCheck aria-hidden /> On</Badge>
                      : <Badge variant="outline"><ShieldOff aria-hidden /> Off</Badge>}
                  </TableCell>
                  <TableCell className="hidden text-sm text-muted-foreground md:table-cell">
                    {m.lastActiveAt ? <time dateTime={m.lastActiveAt} title={new Date(m.lastActiveAt).toLocaleString()}>{ago(m.lastActiveAt, now)}</time> : 'Not yet'}
                  </TableCell>
                  <TableCell className="text-right">
                    {(you || choices.length > 1) && (
                      <Button variant="ghost" size="sm" onClick={() => void remove(m)}>{you ? 'Leave' : 'Remove'}</Button>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Card>

      {manage && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base"><MailPlus className="size-4" aria-hidden /> Pending invitations</CardTitle>
            <CardDescription>{invites.length ? 'Links that have not been used yet. Revoke one to stop it working.' : 'No invitations waiting. Invite someone above.'}</CardDescription>
          </CardHeader>
          {invites.length > 0 && (
            <CardContent>
              <ul className="divide-y">
                {invites.map((i) => {
                  const soon = new Date(i.expiresAt).getTime() - now < 2 * DAY;
                  return (
                    <li key={i.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
                      <span className="min-w-0 flex-1 truncate font-medium">{i.email}</span>
                      <Badge variant="secondary">{label(i.role)}</Badge>
                      <span className={cn('text-xs', soon ? 'text-destructive' : 'text-muted-foreground')}>
                        {i.invitedBy ? `Invited by ${i.invitedBy} · ` : ''}expires {new Date(i.expiresAt).toLocaleDateString()}
                      </span>
                      <Button variant="ghost" size="sm" onClick={() => void revoke(i.id)}>Revoke</Button>
                    </li>
                  );
                })}
              </ul>
            </CardContent>
          )}
        </Card>
      )}

      <Card>
        <CardHeader><CardTitle className="text-base">What each role can do</CardTitle></CardHeader>
        <CardContent>
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            {(Object.keys(ROLE_HELP) as Role[]).map((r) => (
              <div key={r}><dt className="font-medium">{label(r)}</dt><dd className="text-muted-foreground">{ROLE_HELP[r]}</dd></div>
            ))}
          </dl>
        </CardContent>
      </Card>
    </div>
  );
}

const DAY = 86_400_000;
const label = (r: Role) => r[0]!.toUpperCase() + r.slice(1);

/** "Just now", "3 hours ago", "Yesterday", "5 days ago", then the date. */
function ago(iso: string, now: number): string {
  const ms = now - new Date(iso).getTime();
  if (ms < 60 * 60_000) return 'Just now';
  if (ms < DAY) return `${Math.floor(ms / 3_600_000)} h ago`;
  const days = Math.floor(ms / DAY);
  if (days === 1) return 'Yesterday';
  if (days < 30) return `${days} days ago`;
  return new Date(iso).toLocaleDateString();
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
              {(['admin', 'member', 'viewer'] as const).map((r) => <option key={r} value={r} title={ROLE_HELP[r]}>{label(r)}</option>)}
            </NativeSelect>
          </Field>
          <Button type="submit" disabled={busy}>{busy ? 'Inviting…' : 'Create invite'}</Button>
        </form>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {created && (
          <Alert>
            <AlertTitle>Invite link for {created.invitation.email}</AlertTitle>
            <AlertDescription className="grid gap-2">
              <span>{created.emailed ? 'We emailed it to them. You can also send it yourself; it is shown only once.' : 'Send this link yourself. It is shown only once.'}</span>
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
