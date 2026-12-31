'use client';

/** Runs while the page is being read, before anything else. On the client it is inert: React must not make a script that would never run. */
export function InlineScript({ html }: { html: string }) {
  return <script type={typeof window === 'undefined' ? 'text/javascript' : 'text/plain'} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: html }} />;
}
