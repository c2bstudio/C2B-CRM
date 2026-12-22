'use client';

import { Button } from '@c2b/ui/button';

export default function PageFailed() {
  return <main className="mx-auto max-w-xl px-4 py-24 text-center"><h1 className="text-xl font-semibold">This page could not load</h1><p className="mt-2 mb-4 text-muted-foreground">Try again in a moment.</p><Button onClick={() => window.location.reload()}>Try again</Button></main>;
}
