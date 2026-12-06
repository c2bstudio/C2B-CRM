'use client';

import { useRouter } from 'next/navigation';
import { signUpInput } from '@c2b/schemas';
import { api } from '@/lib/api';
import { AuthForm, AuthShell } from '../auth-form';

export default function SignUpPage() {
  const router = useRouter();
  return (
    <AuthShell title="Create your workspace">
      <AuthForm
        schema={signUpInput}
        submitLabel="Create account"
        submit={async (body) => {
          await api('/v1/auth/sign-up', { method: 'POST', body });
          router.replace('/');
        }}
        fields={[
          { name: 'name', label: 'Your name', autoComplete: 'name' },
          { name: 'workspaceName', label: 'Business or agency name', autoComplete: 'organization' },
          { name: 'email', label: 'Work email', type: 'email', autoComplete: 'email' },
          { name: 'password', label: 'Password (10+ characters)', type: 'password', autoComplete: 'new-password' },
        ]}
        footer={{ text: 'Already have an account?', href: '/sign-in', link: 'Sign in' }}
      />
    </AuthShell>
  );
}
