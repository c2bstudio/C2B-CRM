'use client';

import { signUpInput } from '@c2b/schemas';
import { AuthForm } from '../auth-form';

export default function SignUpPage() {
  return (
    <AuthForm
      title="Create your workspace"
      submitLabel="Create account"
      endpoint="/v1/auth/sign-up"
      schema={signUpInput}
      fields={[
        { name: 'name', label: 'Your name', autoComplete: 'name' },
        { name: 'workspaceName', label: 'Business or agency name', autoComplete: 'organization' },
        { name: 'email', label: 'Work email', type: 'email', autoComplete: 'email' },
        { name: 'password', label: 'Password (10+ characters)', type: 'password', autoComplete: 'new-password' },
      ]}
      footer={{ text: 'Already have an account?', href: '/sign-in', link: 'Sign in' }}
    />
  );
}
