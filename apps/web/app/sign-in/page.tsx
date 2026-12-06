'use client';

import { signInInput } from '@c2b/schemas';
import { AuthForm } from '../auth-form';

export default function SignInPage() {
  return (
    <AuthForm
      title="Sign in"
      submitLabel="Sign in"
      endpoint="/v1/auth/sign-in"
      schema={signInInput}
      fields={[
        { name: 'email', label: 'Email', type: 'email', autoComplete: 'email' },
        { name: 'password', label: 'Password', type: 'password', autoComplete: 'current-password' },
      ]}
      footer={{ text: 'New to C2B CRM?', href: '/sign-up', link: 'Create an account' }}
    />
  );
}
