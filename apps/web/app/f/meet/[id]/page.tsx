'use client';

import { useParams } from 'next/navigation';
import { Booker } from '../../booker';
import { useFrame } from '../../visitor';

/** /f/meet/:id, where visitors book a time: on its own, or in a frame on a website. */
export default function MeetPage() {
  const { id } = useParams<{ id: string }>();
  const root = useFrame();
  return <main ref={root} className="mx-auto w-full max-w-xl p-4 sm:p-6"><Booker key={id} id={id} /></main>;
}
