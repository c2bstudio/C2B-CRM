'use client';

import { useParams } from 'next/navigation';
import { VisitorForm } from '../visitor-form';
import { useFrame } from '../visitor';

/** /f/:id, a workspace's form for its visitors: on its own, or in a frame on their website. */
export default function FormPage() {
  const { id } = useParams<{ id: string }>();
  const root = useFrame();
  return <main ref={root} className="mx-auto w-full max-w-xl p-4 sm:p-6"><VisitorForm key={id} id={id} /></main>;
}
