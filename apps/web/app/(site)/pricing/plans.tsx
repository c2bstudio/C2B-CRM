'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { BillingPeriod, Plan, PlanLimits } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { LIMIT_NAME, PLAN_NAME } from '@/lib/plans';

const rupees = (paise: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: paise % 100 ? 2 : 0 }).format(paise / 100);
const shown = (v: number | null) => (v === null ? 'Unlimited' : v === 0 ? 'None' : v.toLocaleString('en-IN'));
const LIMITS: Record<keyof PlanLimits, string> = { ...LIMIT_NAME, workspaces: 'Client workspaces' };
const FOR: Record<Plan['key'], string> = { free: 'One person, starting out', starter: 'A small team', growth: 'A team that automates its work', pro: 'A larger business', agency: 'Agencies that run it for clients' };

export function Plans({ plans }: { plans: Plan[] }) {
  const [period, setPeriod] = useState<BillingPeriod>('monthly');
  const limit = (p: Plan, k: keyof PlanLimits) => (k === 'workspaces' && p.limits[k] === 1 ? 'None' : shown(p.limits[k]));
  return (
    <section aria-label="Plans" className="grid gap-6">
      <fieldset className="flex w-fit gap-1 rounded-md border bg-card p-1 text-sm font-medium">
        <legend className="sr-only">Pay by the</legend>
        {(['monthly', 'yearly'] as const).map((p) => (
          <label key={p} className="cursor-pointer rounded-sm px-3 py-1.5 has-checked:bg-primary has-checked:text-primary-foreground has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring">
            <input type="radio" name="period" className="sr-only" checked={period === p} onChange={() => setPeriod(p)} />{p === 'monthly' ? 'Monthly' : 'Yearly, two months free'}
          </label>
        ))}
      </fieldset>
      <ul className="grid border-t border-l bg-card sm:grid-cols-2 lg:grid-cols-5">
        {plans.map((p) => (
          <li key={p.key} className="flex flex-col gap-5 border-r border-b p-5">
            <div className="lg:min-h-20"><h2 className="text-lg font-semibold">{PLAN_NAME[p.key]}</h2><p className="text-sm text-muted-foreground">{FOR[p.key]}</p></div>
            <p><span className="text-2xl font-bold tabular-nums">{rupees(period === 'yearly' ? p.yearlyPaise : p.monthlyPaise)}</span><span className="block text-sm text-muted-foreground">{p.monthlyPaise === 0 ? 'forever' : period === 'yearly' ? 'a year' : 'a month'}</span></p>
            <Button asChild variant={p.key === 'growth' ? 'default' : 'outline'}><Link href={p.key === 'free' ? '/sign-up' : `/sign-up?plan=${p.key}&period=${period}`} aria-label={`Start with ${PLAN_NAME[p.key]}`}>{p.key === 'free' ? 'Start free' : 'Choose'}</Link></Button>
            <dl className="grid gap-2 text-sm">
              {(Object.keys(LIMITS) as (keyof PlanLimits)[]).map((k) => <div key={k} className="flex justify-between gap-3"><dt className="text-muted-foreground">{LIMITS[k]}</dt><dd className="text-right font-medium tabular-nums">{limit(p, k)}</dd></div>)}
            </dl>
          </li>
        ))}
      </ul>
    </section>
  );
}
