'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, ExternalLink, FileText, Wallet as WalletIcon } from 'lucide-react';
import {
  topUpInput, saveWalletLimitsInput, type BillingCharge, type BillingChargePage, type BillingOverview, type BillingPeriod, type LedgerLine, type LedgerPage, type Plan, type PlanKey, type PlanLimits,
  type PlanStatus, type TopUpInput, type Wallet, type SaveWalletLimitsInput,
} from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api, ApiFailure } from '@/lib/api';
import { useFeatures } from '@/lib/features';
import { formatMoney, parseMoney } from '@/lib/money';
import { LEDGER_REASON, LIMIT_NAME, PLAN_NAME, planLines } from '@/lib/plans';
import { errorMessage, SavedNote, useSave, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { LoadingLines } from '../../loading-parts';

const when = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });
const typed = (paise: number) => (paise / 100).toFixed(2);

export default function BillingPage() {
  const { me } = useSession();
  return <Billing key={me.workspace.id} />;
}

function Billing() {
  const features = useFeatures();
  const [status, setStatus] = useState<PlanStatus | null>(null);
  const [plans, setPlans] = useState<Plan[] | null>(null);
  /** Undefined while loading; null for people who do not pay for the account. */
  const [mine, setMine] = useState<BillingOverview | null>();
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const gen = useRef(0);
  /** Razorpay was asked, and what is on the screen is its answer. */
  const [looked, setLooked] = useState(false);

  /** The top-up someone went to pay for. */
  const topUpId = useRef<string>(undefined);

  const load = useCallback(async (fresh = false) => {
    const g = ++gen.current;
    try {
      const own = await (fresh ? api<BillingOverview>('/v1/billing/refresh', { method: 'POST', body: { topUpId: topUpId.current } }) : api<BillingOverview>('/v1/billing'))
        .catch((err: unknown) => { if (err instanceof ApiFailure && err.status === 403) return null; throw err; });
      const [now, all] = await Promise.all([api<PlanStatus>('/v1/billing/plan'), api<Plan[]>('/v1/plans')]);
      if (g !== gen.current) return;
      setMine(own);
      setStatus(now);
      setPlans(all);
      setLooked(fresh);
      setError(null);
      setVersion((v) => v + 1);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);

  // Someone who went to pay in another tab comes back: look what happened, at most every 20 seconds.
  // One write at a time, whichever card it is in.
  const [writing, setWriting] = useState(false);
  const hold: Hold = async (fn) => { setWriting(true); try { await fn(); } finally { setWriting(false); } };
  const [paying, setPaying] = useState(false);
  const waiting = paying || !!mine?.waiting;
  useEffect(() => {
    if (!waiting) return;
    let last = 0;
    const look = () => { if (document.visibilityState === 'visible' && Date.now() - last > 20_000) { last = Date.now(); void load(true); } };
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, [waiting, load]);

  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Plan and billing</h1>
        <p className="text-sm text-muted-foreground">Your plan, what is used of it, and what you paid.</p>
      </header>
      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle><Button size="sm" variant="outline" className="mt-2 w-fit" onClick={() => void load()}>Try again</Button></Alert>}
      {!status && !error && <LoadingLines />}
      {features && !features.billing && <Alert><AlertTitle>Paid plans are not set up on this server yet, so nothing is limited.</AlertTitle></Alert>}
      {mine?.testMode && <Alert><AlertTitle>Test mode: no real money moves.</AlertTitle></Alert>}
      {status && <UsageCard status={status} mine={mine ?? null} looked={looked} locked={writing} hold={hold} onChanged={load} />}
      {mine === null && <p className="text-sm text-muted-foreground">Only an owner of the account can change the plan.</p>}
      {mine && plans && status && features?.billing && <PlanPicker plans={plans} mine={mine} current={mine.subscription?.plan ?? 'free'} locked={writing} hold={hold} onChanged={load} />}
      {mine && features?.billing && <WalletCard wallet={mine.wallet} topUp={mine.topUp} looked={looked} onLook={() => load(true)} onPaying={(id) => { topUpId.current = id; setPaying(true); setLooked(false); }} locked={writing} hold={hold} onChanged={(o) => { gen.current++; setMine(o); }} />}
      {mine && <Ledger key={`ledger-${version}`} />}
      {mine && <Charges key={`charges-${version}`} />}
    </div>
  );
}

type Hold = (fn: () => Promise<void>) => Promise<void>;

/** Said once Razorpay was asked and knows of no payment. Money can be on its way, so it does not say that none was taken. */
const NotPaid = ({ show }: { show: boolean }) => (
  <span role="status" className="block text-sm">{show && 'Razorpay has no payment for this yet. If it failed or you closed the page, press Pay now to try again. If money left your account, wait a few minutes and check again before you pay twice.'}</span>
);

function UsageCard({ status, mine, looked, locked, hold, onChanged }: { status: PlanStatus; mine: BillingOverview | null; looked: boolean; locked: boolean; hold: Hold; onChanged: (fresh?: boolean) => Promise<void> }) {
  const sub = mine?.subscription;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function cancel() {
    if (!sub) return;
    if (!confirm(`Cancel your plan? You keep it until ${sub.currentEnd ? when(sub.currentEnd) : 'the end of the period'}, then you are on the Free plan. Your records are kept.`)) return;
    setBusy(true);
    setError(null);
    try { await api(`/v1/billing/subscription?id=${sub.id}&status=${sub.status}`, { method: 'DELETE' }); } catch (err) { setError(errorMessage(err)); }
    await onChanged(); // after a refusal too: it says that something changed
    setBusy(false);
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">{PLAN_NAME[status.plan]} plan
          {status.trialEndsAt && <Badge variant="secondary">Trial until {when(status.trialEndsAt)}</Badge>}
          {sub?.status === 'past_due' && <Badge variant="outline" className="border-destructive text-destructive">Payment failed</Badge>}
        </CardTitle>
        <CardDescription>
          {sub?.ends && sub.currentEnd ? `Ends on ${when(sub.currentEnd)}.`
            : sub?.nextPlan && sub.currentEnd ? `Changes to ${PLAN_NAME[sub.nextPlan]}, ${sub.nextPeriod}, on ${when(sub.currentEnd)}.`
              : sub?.currentEnd ? `Paid ${sub.period}. Renews on ${when(sub.currentEnd)}.` : 'What this workspace uses of it.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {sub?.status === 'past_due' && <Alert variant="destructive"><AlertTitle>Your last payment did not go through</AlertTitle><AlertDescription>
          It is tried again for a few days, and you keep the plan until then.{sub.payUrl && <a className="underline underline-offset-4" href={sub.payUrl} target="_blank" rel="noopener noreferrer">Check how you pay</a>}</AlertDescription></Alert>}
        {mine?.waiting && (
          <Alert><AlertTitle>{PLAN_NAME[mine.waiting.plan]}, {mine.waiting.period}: waiting for your payment</AlertTitle>
            <AlertDescription>
              <span>Pay on Razorpay&apos;s page, then come back to this one.{sub && ' Your present plan stops once the new one is paid.'} Changed your mind? Do nothing: the page runs out within two days.</span>
              <span className="mt-2 flex flex-wrap gap-2">
                <Button asChild size="sm"><a href={mine.waiting.payUrl!} target="_blank" rel="noopener noreferrer"><ExternalLink /> Pay now</a></Button>
                <Button size="sm" variant="outline" disabled={locked} onClick={() => void hold(() => onChanged(true))}>I have paid</Button>
              </span>
              <NotPaid show={looked} />
            </AlertDescription></Alert>
        )}
        <dl className="grid gap-4 sm:grid-cols-2">
          {(Object.keys(LIMIT_NAME) as (keyof PlanLimits)[]).filter((k) => k !== 'workspaces' || status.limits.workspaces > 1 || status.used.workspaces > 1).map((k) => {
            const [used, max] = [status.used[k], status.enforced ? status.limits[k] : null];
            const full = max !== null && max > 1 && used >= max;
            return (
              <div key={k}>
                <div className="flex justify-between gap-2 text-sm"><dt>{LIMIT_NAME[k]}</dt>
                  <dd className={`tabular-nums ${status.enforced && full ? 'font-medium text-destructive' : 'text-muted-foreground'}`}>{used.toLocaleString('en-IN')} of {max === null ? 'unlimited' : max.toLocaleString('en-IN')}</dd></div>
                {max !== null && max > 0 && <div aria-hidden className="mt-1 h-1.5 overflow-hidden rounded-sm bg-muted"><div className={`h-full ${status.enforced && full ? 'bg-destructive' : 'bg-brand-strong'}`} style={{ width: `${Math.min(100, (used / max) * 100)}%` }} /></div>}
              </div>
            );
          })}
        </dl>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {sub && !sub.ends && <Button variant="outline" size="sm" className="w-fit" disabled={locked} onClick={() => void hold(cancel)}>{busy ? 'Cancelling…' : 'Cancel plan'}</Button>}
      </CardContent>
    </Card>
  );
}

function PlanPicker({ plans, mine, current, locked, hold, onChanged }: { plans: Plan[]; mine: BillingOverview; current: PlanKey; locked: boolean; hold: Hold; onChanged: (fresh?: boolean) => Promise<void> }) {
  const [period, setPeriod] = useState<BillingPeriod>(mine.subscription?.period ?? 'monthly');
  /** Picked on the pricing page before signing up. */
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (mine.subscription || !q.get('plan')) return;
    setPicked(q.get('plan'));
    if (q.get('period') === 'yearly') setPeriod('yearly');
    document.getElementById('plans-heading')?.scrollIntoView();
    // Once, when the plans appear.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [busy, setBusy] = useState<PlanKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The same id while the same choice is tried again. */
  const ids = useRef(new Map<string, string>());
  const at = plans.findIndex((p) => p.key === current);
  async function choose(plan: Plan) {
    const [to, sub] = [plans.indexOf(plan), mine.subscription];
    const up = to > at || (to === at && period === 'yearly' && sub?.period === 'monthly');
    const stay = !!sub?.nextPlan && !sub.ends && plan.key === sub.plan && period === sub.period;
    if (sub && !confirm(stay ? `Stay on ${PLAN_NAME[plan.key]}? The change to ${PLAN_NAME[sub.nextPlan!]} is called off.` : sub.ends ? `Start ${PLAN_NAME[plan.key]} now? You pay for all of it, and your present plan stops.` : up ? `Change to ${PLAN_NAME[plan.key]} now? You pay the difference for the rest of this period, or the whole plan if you pay by UPI.` : `Change to ${PLAN_NAME[plan.key]} at the end of this period? Workflows past its limit are switched off then; nothing is deleted.`)) return;
    setBusy(plan.key);
    setError(null);
    const what = `${plan.key}:${period}`;
    const id = ids.current.get(what) ?? uuidv7();
    ids.current.set(what, id);
    try {
      await api('/v1/billing/subscription', { method: 'POST', body: {
        id, plan: plan.key, period, seen: sub && { id: sub.id, plan: sub.plan, period: sub.period, ends: sub.ends, nextPlan: sub.nextPlan, nextPeriod: sub.nextPeriod },
      } });
      ids.current.delete(what);
      await onChanged();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      setError(errorMessage(err));
      // Shown before anything can be chosen again.
      if (err instanceof ApiFailure && err.code === 'stale') await onChanged();
    } finally { setBusy(null); }
  }
  return (
    <section aria-labelledby="plans-heading" className="grid gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h2 id="plans-heading" className="text-lg font-semibold">Plans</h2><p className="text-sm text-muted-foreground">Prices include GST. Pay by card, UPI or bank account.</p></div>
        <Field label="Pay" htmlFor="plan-period"><NativeSelect id="plan-period" value={period} onChange={(e) => setPeriod(e.target.value as BillingPeriod)}><option value="monthly">Monthly</option><option value="yearly">Yearly, two months free</option></NativeSelect></Field>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {plans.filter((p) => p.key !== 'free').map((p) => {
          const now = p.key === current && mine.subscription?.period === period && !mine.subscription.ends;
          const keep = now && !!mine.subscription?.nextPlan; // a change is planned, and can be called off
          return (
            <li key={p.key}>
              <Card className={`h-full ${now || (!at && picked === p.key) ? 'border-brand-strong' : ''}`}>
                <CardHeader>
                  <CardTitle className="flex items-center justify-between gap-2 text-base">{PLAN_NAME[p.key]}{!at && picked === p.key && <Badge variant="outline">You picked this</Badge>}</CardTitle>
                  <CardDescription><span className="text-xl font-semibold text-foreground tabular-nums">{formatMoney(period === 'yearly' ? p.yearlyPaise : p.monthlyPaise, 'INR')}</span> a {period === 'yearly' ? 'year' : 'month'}</CardDescription>
                </CardHeader>
                <CardContent className="flex grow flex-col gap-4">
                  <ul className="grid gap-1 text-sm">{planLines(p.limits).map((l) => <li key={l} className="flex gap-2"><Check className="mt-0.5 size-4 shrink-0 text-brand-strong" aria-hidden />{l}</li>)}</ul>
                  <Button className="mt-auto" variant={now ? 'outline' : 'default'} disabled={(now && !keep) || locked || mine.subscription?.status === 'past_due'} onClick={() => void hold(() => choose(p))} aria-label={keep ? `Keep ${PLAN_NAME[p.key]}` : now ? `${PLAN_NAME[p.key]} is your plan` : `Choose ${PLAN_NAME[p.key]}`}>
                    {busy === p.key ? 'One moment…' : keep ? 'Keep this plan' : now ? 'Your plan' : 'Choose'}</Button>
                </CardContent>
              </Card>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function WalletCard({ wallet, topUp, looked, locked, hold, onLook, onPaying, onChanged }: { wallet: Wallet; topUp: BillingOverview['topUp']; looked: boolean; locked: boolean; hold: Hold; onLook: () => Promise<void>; onPaying: (id: string) => void; onChanged: (o: BillingOverview) => void }) {
  const top = useSave(topUpInput);
  const limits = useSave(saveWalletLimitsInput);
  const [amount, setAmount] = useState('500');
  const [link, setLink] = useState<{ id: string; url: string | null }>(() => ({ id: uuidv7(), url: null }));
  const [cap, setCap] = useState(wallet.capPaise === null ? '' : typed(wallet.capPaise));
  const [low, setLow] = useState(typed(wallet.lowPaise));
  // What the fields started from: a later look at the wallet leaves them as they are.
  const [was, setWas] = useState({ capPaise: wallet.capPaise, lowPaise: wallet.lowPaise });
  useUnloadWarning((cap.trim() ? parseMoney(cap) : null) !== was.capPaise || parseMoney(low) !== was.lowPaise);
  // Once it is paid, that link is used up. What is typed below stays.
  const mine = topUp?.id === link.id ? topUp : null;
  if (mine?.paid) setLink({ id: uuidv7(), url: null });
  function pay(e: FormEvent) {
    e.preventDefault();
    void hold(() => top.run({ id: link.id, amountPaise: parseMoney(amount) ?? NaN }, async (data: TopUpInput) => {
      const { payUrl } = await api<{ payUrl: string }>('/v1/billing/top-ups', { method: 'POST', body: data });
      setLink({ id: data.id, url: payUrl });
      onPaying(data.id);
    }));
  }
  function save(e: FormEvent) {
    e.preventDefault();
    void hold(() => limits.run({ capPaise: cap.trim() ? parseMoney(cap) ?? NaN : null, lowPaise: parseMoney(low) ?? NaN, was }, async (data: SaveWalletLimitsInput) => {
      onChanged(await api<BillingOverview>('/v1/billing/wallet', { method: 'PUT', body: data }));
      setWas({ capPaise: data.capPaise, lowPaise: data.lowPaise });
    }));
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base"><WalletIcon className="size-4" aria-hidden /> Usage wallet</CardTitle>
        <CardDescription>For what costs money each time, such as SMS and the assistant. It stops when the wallet is empty; you are never billed later.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6">
        <p><span className="text-2xl font-semibold tabular-nums">{formatMoney(wallet.balancePaise, 'INR')}</span> <span className="text-sm text-muted-foreground">left, {formatMoney(wallet.spentPaise, 'INR')} used this month</span></p>
        <form method="post" noValidate onSubmit={pay} className="flex flex-wrap items-end gap-3">
          <Field label="Add (₹)" htmlFor="top-amount"><Input id="top-amount" inputMode="decimal" value={amount} disabled={top.busy} onChange={(e) => { setAmount(e.target.value); setLink({ id: uuidv7(), url: null }); }} /></Field>
          {link.url
            ? <><Button asChild><a href={link.url} target="_blank" rel="noopener noreferrer"><ExternalLink /> Pay now</a></Button><Button type="button" variant="outline" disabled={locked} onClick={() => void hold(onLook)}>I have paid</Button></>
            : <Button type="submit" disabled={locked}>{top.busy ? 'One moment…' : 'Top up'}</Button>}
        </form>
        {link.url && <p role="status" className="text-sm text-muted-foreground">Pay on Razorpay&apos;s page, then come back to this one.</p>}
        <NotPaid show={looked && !!link.url && mine?.paid === false} />
        {top.error && <p role="alert" className="text-sm text-destructive">{top.error}</p>}
        <form method="post" noValidate onSubmit={save} className="grid gap-4 border-t pt-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Spend at most in a month (₹, empty for no cap)" htmlFor="wallet-cap"><Input id="wallet-cap" inputMode="decimal" value={cap} disabled={limits.busy} onChange={(e) => setCap(e.target.value)} /></Field>
            <Field label="Email me when less than this is left (₹)" htmlFor="wallet-low"><Input id="wallet-low" inputMode="decimal" value={low} disabled={limits.busy} onChange={(e) => setLow(e.target.value)} /></Field>
          </div>
          {limits.error && <p role="alert" className="text-sm text-destructive">{limits.error}</p>}
          <div className="flex items-center justify-end gap-3"><SavedNote show={limits.done} /><Button type="submit" variant="outline" disabled={locked}>{limits.busy ? 'Saving…' : 'Save'}</Button></div>
        </form>
      </CardContent>
    </Card>
  );
}

/** A list that loads more, for the two below. */
function useMore<T>(path: string) {
  const [items, setItems] = useState<T[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  const load = useCallback(async (cursor?: string) => {
    setBusy(true);
    try {
      const p = await api<{ items: T[]; nextCursor: string | null }>(`${path}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (!live.current) return;
      setItems((had) => (cursor ? [...(had ?? []), ...p.items] : p.items));
      setNext(p.nextCursor);
      setError(null);
    } catch (err) { if (live.current) setError(errorMessage(err)); } finally { if (live.current) setBusy(false); }
  }, [path]);
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; }; }, [load]);
  const foot = <>{error && <p role="alert" className="p-3 text-sm text-destructive">{error}</p>}{error && !items && <Button size="sm" variant="outline" disabled={busy} onClick={() => void load()}>Try again</Button>}{next && <div className="pt-3 text-center"><Button size="sm" variant="outline" disabled={busy} onClick={() => void load(next)}>{busy ? 'Loading…' : 'Show more'}</Button></div>}</>;
  return { items, foot, error };
}

function Ledger() {
  const { items, foot, error } = useMore<LedgerPage['items'][number]>('/v1/billing/ledger');
  if (!items?.length && !error) return null;
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Wallet history</CardTitle></CardHeader>
      <CardContent>
        <ul className="divide-y text-sm">
          {items?.map((l: LedgerLine) => (
            <li key={l.id} className="flex justify-between gap-3 py-2">
              <span className="min-w-0"><span className="block">{LEDGER_REASON[l.reason]}{l.quantity > 1 && ` × ${l.quantity.toLocaleString('en-IN')}`}</span><span className="block truncate text-xs text-muted-foreground">{[when(l.createdAt), l.workspace].filter(Boolean).join(' · ')}</span></span>
              <span className="text-right whitespace-nowrap tabular-nums">{l.deltaPaise > 0 && '+'}{formatMoney(l.deltaPaise, 'INR')}<span className="block text-xs text-muted-foreground">{formatMoney(l.balanceAfterPaise, 'INR')} left</span></span>
            </li>
          ))}
        </ul>
        {foot}
      </CardContent>
    </Card>
  );
}

function Charges() {
  const { items, foot } = useMore<BillingChargePage['items'][number]>('/v1/billing/charges');
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Invoices from us</CardTitle><CardDescription>Made out to your business as it is in Settings, Business.</CardDescription></CardHeader>
      <CardContent>
        {items?.length === 0 && <p className="text-sm text-muted-foreground">Nothing paid yet.</p>}
        <ul className="divide-y text-sm">
          {items?.map((c: BillingCharge) => (
            <li key={c.id} className="flex items-center justify-between gap-3 py-2">
              <span className="min-w-0"><Link href={`/print/billing/${c.id}`} className="inline-flex items-center gap-1 font-medium hover:underline"><FileText className="size-4" aria-hidden /> {c.number}</Link><span className="block truncate text-xs text-muted-foreground">{when(c.paidAt)} · {c.about}</span></span>
              <span className="text-right whitespace-nowrap tabular-nums">{formatMoney(c.amountPaise, c.currency)}{c.refundedPaise > 0 && <span className="block text-xs text-muted-foreground">{formatMoney(c.refundedPaise, c.currency)} refunded</span>}</span>
            </li>
          ))}
        </ul>
        {foot}
      </CardContent>
    </Card>
  );
}
