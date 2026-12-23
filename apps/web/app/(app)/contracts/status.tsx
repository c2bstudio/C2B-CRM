import type { ContractStatus } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';

export const STATUS_LABEL: Record<ContractStatus, string> = { draft: 'Draft', sent: 'Waiting for signature', signed: 'Signed', declined: 'Declined' };
const VARIANT = { draft: 'outline', sent: 'brand', signed: 'success', declined: 'secondary' } as const;

export function StatusBadge({ status }: { status: ContractStatus }) {
  return <Badge variant={VARIANT[status]}>{STATUS_LABEL[status]}</Badge>;
}
