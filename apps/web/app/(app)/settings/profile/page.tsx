'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { CheckCircle2, KeyRound, SlidersHorizontal, UserRound } from 'lucide-react';
import {
  changePasswordInput, updateProfileInput, type DateFormat, type Profile, type Validator,
} from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api, ApiFailure } from '@/lib/api';
import { useSession } from '@/lib/session';

const message = (err: unknown) => (err instanceof ApiFailure ? err.message : 'Could not reach the server');

const DATE_FORMATS: { value: DateFormat; label: string }[] = [
  { value: 'dd/mm/yyyy', label: 'Day / month / year' },
  { value: 'mm/dd/yyyy', label: 'Month / day / year' },
  { value: 'yyyy-mm-dd', label: 'Year-month-day' },
];
const example = (f: DateFormat) => {
  const d = new Date();
  const [dd, mm, yyyy] = [String(d.getDate()).padStart(2, '0'), String(d.getMonth() + 1).padStart(2, '0'), String(d.getFullYear())];
  return f === 'dd/mm/yyyy' ? `${dd}/${mm}/${yyyy}` : f === 'mm/dd/yyyy' ? `${mm}/${dd}/${yyyy}` : `${yyyy}-${mm}-${dd}`;
};

const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';

export default function ProfilePage() {
  const { refresh } = useSession();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    api<Profile>('/v1/profile').then(setProfile, (err: unknown) => setLoadError(message(err)));
  }, []);

  if (!profile) return <p className="text-muted-foreground" role={loadError ? 'alert' : undefined}>{loadError ?? 'Loading your profile…'}</p>;

  // Each card takes back only its own fields: two saves can answer in either
  // order, and the later answer must not undo the other card's change.
  const saved = (next: Profile, fields: readonly (keyof Profile)[]) => {
    setProfile((p) => (p ? { ...p, ...Object.fromEntries(fields.map((f) => [f, next[f]])) } : next));
    void refresh();          // the header shows the name
  };

  return (
    <div className="grid max-w-3xl gap-6">
      <section className="flex flex-wrap items-center gap-4 rounded-xl border bg-card p-5">
        <div aria-hidden className="grid size-16 shrink-0 place-items-center rounded-full bg-brand text-xl font-semibold text-brand-foreground">
          {initials(profile.name)}
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-semibold">{profile.name}</h1>
          <p className="truncate text-sm text-muted-foreground">
            {[profile.jobTitle, profile.email].filter(Boolean).join(' · ')}
          </p>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <Badge variant={profile.mfaEnabled ? 'success' : 'outline'}>{profile.mfaEnabled ? 'Two-factor on' : 'Two-factor off'}</Badge>
          <Badge variant="outline">Since {new Date(profile.createdAt).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })}</Badge>
        </div>
      </section>

      <DetailsCard profile={profile} onSaved={saved} />
      <PreferencesCard profile={profile} onSaved={saved} />
      <PasswordCard />
    </div>
  );
}

/** Shared save logic for one card: validate with the API's schema, send, report. */
function useSave<T>(schema: Validator<T>) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function run(raw: unknown, send: (data: T) => Promise<void>) {
    setError(null);
    setDone(false);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the form');
    setBusy(true);
    try {
      await send(parsed.data);
      setDone(true);
      timer.current = setTimeout(() => setDone(false), 3000);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }
  return { error, busy, done, run };
}

function SavedNote({ show, text = 'Saved' }: { show: boolean; text?: string }) {
  return (
    <span role="status" className="flex items-center gap-1 text-sm text-muted-foreground">
      {show && <><CheckCircle2 className="size-4 text-success" aria-hidden /> {text}</>}
    </span>
  );
}

function DetailsCard({ profile, onSaved }: { profile: Profile; onSaved: (p: Profile, fields: readonly (keyof Profile)[]) => void }) {
  const { error, busy, done, run } = useSave(updateProfileInput);
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    void run({ name: f.get('name'), jobTitle: f.get('jobTitle'), phone: f.get('phone') },
      async (data) => onSaved(await api<Profile>('/v1/profile', { method: 'PATCH', body: data }), ['name', 'jobTitle', 'phone']));
  }
  return (
    <Card>
      <form onSubmit={submit} noValidate>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><UserRound className="size-5 text-muted-foreground" aria-hidden /> Personal details</CardTitle>
          <CardDescription>How colleagues in your workspaces see you.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field label="Full name" htmlFor="name">
            <Input id="name" name="name" defaultValue={profile.name} autoComplete="name" required />
          </Field>
          <Field label="Job title" htmlFor="jobTitle" hint="Optional, for example Sales manager">
            <Input id="jobTitle" name="jobTitle" defaultValue={profile.jobTitle ?? ''} autoComplete="organization-title" />
          </Field>
          <Field label="Phone" htmlFor="phone" hint="With country code, for example +91 98000 00000">
            <Input id="phone" name="phone" type="tel" defaultValue={profile.phone ?? ''} autoComplete="tel" />
          </Field>
          <Field label="Email" htmlFor="email" hint="You sign in with this email.">
            <Input id="email" value={profile.email} readOnly className="bg-muted" />
          </Field>
          {error && <p role="alert" className="text-sm text-destructive sm:col-span-2">{error}</p>}
        </CardContent>
        <CardFooter className="justify-between gap-3">
          <SavedNote show={done} />
          <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save details'}</Button>
        </CardFooter>
      </form>
    </Card>
  );
}

function PreferencesCard({ profile, onSaved }: { profile: Profile; onSaved: (p: Profile, fields: readonly (keyof Profile)[]) => void }) {
  const { error, busy, done, run } = useSave(updateProfileInput);
  const [format, setFormat] = useState<DateFormat>(profile.dateFormat);
  // Browsers name some zones differently (Asia/Calcutta vs Asia/Kolkata), so
  // keep the saved one in the list: otherwise the next save would clear it.
  // Chromium leaves UTC out of its list; offer it everywhere.
  const zones = useMemo(() => {
    const all = Intl.supportedValuesOf('timeZone');
    const options = all.includes('UTC') ? all : [...all, 'UTC'];
    return profile.timezone && !options.includes(profile.timezone) ? [profile.timezone, ...options] : options;
  }, [profile.timezone]);
  const deviceZone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone, []);

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const tz = String(f.get('timezone') ?? '');
    void run({ timezone: tz || null, dateFormat: f.get('dateFormat') },
      async (data) => onSaved(await api<Profile>('/v1/profile', { method: 'PATCH', body: data }), ['timezone', 'dateFormat']));
  }
  return (
    <Card>
      <form onSubmit={submit} noValidate>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><SlidersHorizontal className="size-5 text-muted-foreground" aria-hidden /> Preferences</CardTitle>
          <CardDescription>Used for reminders, meeting times and every date you see.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field label="Time zone" htmlFor="timezone" hint={`This device is set to ${deviceZone}.`}>
            <NativeSelect id="timezone" name="timezone" defaultValue={profile.timezone ?? ''}>
              <option value="">Same as the workspace</option>
              {zones.map((z) => <option key={z} value={z}>{z.replaceAll('_', ' ')}</option>)}
            </NativeSelect>
          </Field>
          <Field label="Date format" htmlFor="dateFormat" hint={`Today shows as ${example(format)}`}>
            <NativeSelect id="dateFormat" name="dateFormat" value={format} onChange={(e) => setFormat(e.target.value as DateFormat)}>
              {DATE_FORMATS.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
            </NativeSelect>
          </Field>
          {error && <p role="alert" className="text-sm text-destructive sm:col-span-2">{error}</p>}
        </CardContent>
        <CardFooter className="justify-between gap-3">
          <SavedNote show={done} />
          <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save preferences'}</Button>
        </CardFooter>
      </form>
    </Card>
  );
}

function PasswordCard() {
  const { error, busy, done, run } = useSave(changePasswordInput);
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    void run({ currentPassword: f.get('currentPassword'), newPassword: f.get('newPassword') }, async (data) => {
      await api('/v1/profile/password', { method: 'POST', body: data });
      form.reset();
    });
  }
  return (
    <Card>
      <form onSubmit={submit} noValidate>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><KeyRound className="size-5 text-muted-foreground" aria-hidden /> Password</CardTitle>
          <CardDescription>Changing it signs you out on every other device.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field label="Current password" htmlFor="currentPassword">
            <Input id="currentPassword" name="currentPassword" type="password" autoComplete="current-password" />
          </Field>
          <Field label="New password" htmlFor="newPassword" hint="At least 10 characters. A short sentence works well.">
            <Input id="newPassword" name="newPassword" type="password" autoComplete="new-password" />
          </Field>
          {error && <p role="alert" className="text-sm text-destructive sm:col-span-2">{error}</p>}
        </CardContent>
        <CardFooter className="justify-between gap-3">
          <SavedNote show={done} text="Password changed" />
          <Button type="submit" variant="outline" disabled={busy}>{busy ? 'Changing…' : 'Change password'}</Button>
        </CardFooter>
      </form>
    </Card>
  );
}
