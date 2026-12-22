'use client';

import { useState } from 'react';
import { forgotPasswordInput } from '@c2b/schemas';
import { api } from '@/lib/api';
import { AuthForm, AuthShell } from '../auth-form';

export default function ForgotPasswordPage() {
  const [sent, setSent] = useState<string | null>(null);
  if (sent) {
    return (
      <AuthShell title="Check your email" intro={<p role="status">If <strong className="text-foreground">{sent}</strong> has an account, a link to choose a new password is on its way. It works for 30 minutes.</p>}>
        <a href="/sign-in" className="mt-6 text-sm font-medium underline underline-offset-4">Back to sign in</a>
      </AuthShell>
    );
  }
  return (
    <AuthShell title="Forgot your password?" intro="We will email you a link to choose a new one.">
      <AuthForm
        schema={forgotPasswordInput}
        submitLabel="Email me a link"
        fields={[{ name: 'email', label: 'Email', type: 'email', autoComplete: 'email' }]}
        submit={async (body) => {
          await api('/v1/auth/forgot-password', { method: 'POST', body });
          setSent(body.email);
        }}
        footer={{ text: 'Remembered it?', href: '/sign-in', link: 'Sign in' }}
      />
    </AuthShell>
  );
}
