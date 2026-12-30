'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { signUpInput, type PlanKey } from '@c2b/schemas';
import { api } from '@/lib/api';
import { forgetPartnerRef, partnerRef } from '@/lib/partner';
import { PLAN_NAME } from '@/lib/plans';
import { noteSignedIn } from '@/lib/signed-in';
import { AuthForm, AuthShell } from '../auth-form';

function SignUp() {
  const router = useRouter();
  const params = useSearchParams();
  // Picked on the pricing page.
  const asked = params.get('plan');
  const plan = asked && asked !== 'free' && Object.hasOwn(PLAN_NAME, asked) ? (asked as PlanKey) : null;
  const period = params.get('period') === 'yearly' ? 'yearly' : 'monthly';
  return (
    <AuthShell title="Create your workspace" intro={plan
      ? `You picked the ${PLAN_NAME[plan]} plan, paid ${period}. You can pay for it next, or try Growth for 14 days first.`
      : 'Free to start, with 14 days of the Growth plan to try. No card needed.'}>
      <AuthForm
        schema={signUpInput}
        botCheck
        submitLabel="Create account"
        submit={async (body) => {
          await api('/v1/auth/sign-up', { method: 'POST', body: { ...body, ref: partnerRef() } });
          forgetPartnerRef();
          noteSignedIn(true);
          router.replace(plan ? `/settings/billing?plan=${plan}&period=${period}` : '/');
        }}
        fields={[
          { name: 'name', label: 'Your name', autoComplete: 'name' },
          { name: 'workspaceName', label: 'Business or agency name', autoComplete: 'organization' },
          { name: 'email', label: 'Work email', type: 'email', autoComplete: 'email' },
          { name: 'password', label: 'Password', type: 'password', autoComplete: 'new-password' },
        ]}
        footer={{ text: 'Already have an account?', href: '/sign-in', link: 'Sign in' }}
      />
    </AuthShell>
  );
}

export default function SignUpPage() {
  return <Suspense><SignUp /></Suspense>;
}
