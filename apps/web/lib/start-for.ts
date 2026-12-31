import { useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';

/**
 * ?for=<contact>: start a new record for them, from the progress line on their
 * page. Read once and taken out of the address, so reloading the list or coming
 * back to it does not open the dialog again.
 */
export function useStartFor(): string {
  const params = useSearchParams();
  const [contactId] = useState(() => params.get('for') ?? '');
  useEffect(() => { if (contactId) window.history.replaceState(null, '', window.location.pathname); }, [contactId]);
  return contactId;
}
