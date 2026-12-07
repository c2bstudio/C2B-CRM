import type { LeadStatus } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';

export const STATUS_LABEL: Record<LeadStatus, string> = {
  new: 'New', contacted: 'Contacted', qualified: 'Qualified', unqualified: 'Not a fit', converted: 'Converted',
};
const VARIANT = { new: 'brand', contacted: 'secondary', qualified: 'success', unqualified: 'outline', converted: 'default' } as const;

export function StatusBadge({ status }: { status: LeadStatus }) {
  return <Badge variant={VARIANT[status]}>{STATUS_LABEL[status]}</Badge>;
}
