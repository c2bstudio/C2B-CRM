'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { Contract } from '@c2b/schemas';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { ContractPageView } from '../../../contract-view';

/** /print/contracts/:id, for the team; clients read theirs in the portal. */
export default function PrintContractPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [state, setState] = useState<{ id: string; contract: Contract | null; error: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    api<Contract>(`/v1/contracts/${encodeURIComponent(id)}`).then(
      (contract) => { if (live) { setState({ id, contract, error: null }); document.title = `${contract.number} ${contract.title}`; } },
      (err) => {
        if (!live) return;
        if (err instanceof ApiFailure && err.status === 401) router.replace(`/sign-in?next=${encodeURIComponent(window.location.pathname)}`);
        else setState({ id, contract: null, error: errorMessage(err) });
      },
    );
    return () => { live = false; };
  }, [id, router]);
  const now = state?.id === id ? state : null;
  return <ContractPageView contract={now?.contract ?? null} error={now?.error ?? null}
    bar={<Link href={`/contracts/${id}`} className="inline-flex items-center gap-1 hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Back</Link>} />;
}
