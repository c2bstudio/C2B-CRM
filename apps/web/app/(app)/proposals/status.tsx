import type { QuoteStatus } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';

export const STATUS_LABEL: Record<QuoteStatus, string> = { draft: 'Draft', sent: 'Sent', accepted: 'Accepted', declined: 'Declined' };
const VARIANT = { draft: 'outline', sent: 'brand', accepted: 'success', declined: 'secondary' } as const;

export function StatusBadge({ status }: { status: QuoteStatus }) {
  return <Badge variant={VARIANT[status]}>{STATUS_LABEL[status]}</Badge>;
}
