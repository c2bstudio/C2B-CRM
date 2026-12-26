'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Gauge, MailCheck } from 'lucide-react';
import type { PlanLimits, PlanStatus, VerifyEmailSent } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { api } from '@/lib/api';
import { LIMIT_NAME, PLAN_NAME } from '@/lib/plans';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';

/** For an owner who has not confirmed their address: nothing is emailed to clients until then. */
export function ConfirmEmail({ email }: { email: string }) {
  const { refresh } = useSession();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  // They confirm it in another tab and come back here.
  useEffect(() => {
    const look = () => { if (document.visibilityState === 'visible') void refresh(); };
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, [refresh]);
  async function again() {
    setBusy(true);
    setSaid(null);
    try {
      const { status } = await api<VerifyEmailSent>('/v1/auth/verify-email/send', { method: 'POST' });
      if (status === 'done') await refresh();
      else setSaid(status === 'sent' ? 'Sent. It can take a minute to arrive.' : 'Three links are on their way already. Look in your spam folder too.');
    } catch (err) { setSaid(errorMessage(err)); } finally { setBusy(false); }
  }
  return (
    <Alert variant="brand" className="mb-6">
      <MailCheck />
      <AlertTitle>Confirm your email</AlertTitle>
      <AlertDescription>
        <span>We sent a link to <strong className="font-medium break-all text-foreground">{email}</strong>. Until you open it, nothing is emailed to your clients or your team, and your trial waits.</span>
        <span className="mt-2 flex flex-wrap items-center gap-3">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void again()}>{busy ? 'Sending…' : 'Send it again'}</Button>
          <span role="status">{said}</span>
        </span>
      </AlertDescription>
    </Alert>
  );
}

const DAY = 86_400_000;
/** What is worth knowing about the plan: a limit reached, or a trial about to end. */
export function PlanNotice({ path }: { path: string }) {
  const { me } = useSession();
  const [plan, setPlan] = useState<PlanStatus | null>(null);
  const top = path.split('/')[1];
  // Asked again when someone goes to another part of the app, where they may have added something.
  useEffect(() => {
    let live = true;
    api<PlanStatus>('/v1/billing/plan').then((p) => { if (live) setPlan(p); }, () => {});
    return () => { live = false; };
  }, [top]);
  if (!plan?.enforced || path === '/settings/billing') return null;
  const full = (['contacts', 'people', 'workflows', 'clientLogins'] as (keyof PlanLimits)[]).filter((k) => { const max = plan.limits[k]; return max !== null && max > 1 && plan.used[k] >= max; });
  const days = plan.trialEndsAt ? Math.ceil((new Date(plan.trialEndsAt).getTime() - Date.now()) / DAY) : null;
  if (!full.length && (days === null || days > 5 || days < 1)) return null;
  return (
    <Alert variant="brand" className="mb-6">
      <Gauge />
      <AlertTitle>{full.length ? `Your ${PLAN_NAME[plan.plan]} plan is full: ${full.map((k) => `${plan.used[k].toLocaleString('en-IN')} of ${plan.limits[k]!.toLocaleString('en-IN')} ${LIMIT_NAME[k].toLowerCase()}`).join(', ')}` : `Your ${PLAN_NAME[plan.plan]} trial ends ${days! <= 1 ? 'within a day' : `in ${days} days`}`}</AlertTitle>
      <AlertDescription>
        <span>{full.length ? 'What you have is kept, but nothing can be added.' : 'After that you are on the plan you pay for, or the Free plan. Your records are kept.'}{' '}
          {me.role === 'owner' ? <Link href="/settings/billing" className="font-medium text-foreground underline underline-offset-4">See the plans</Link> : 'Ask an owner of the workspace to change the plan.'}</span>
      </AlertDescription>
    </Alert>
  );
}
