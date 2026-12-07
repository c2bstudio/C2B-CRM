import type { Invoice, InvoiceStatus } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';

export const STATUS_LABEL: Record<InvoiceStatus, string> = { draft: 'Draft', sent: 'Issued', paid: 'Paid', void: 'Void' };
const VARIANT = { draft: 'outline', sent: 'brand', paid: 'success', void: 'secondary' } as const;

/** Today in this browser's time zone, as yyyy-mm-dd. */
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
/** Issued, not paid, and past its due date. */
export const isOverdue = (i: Pick<Invoice, 'status' | 'dueOn'>) => i.status === 'sent' && !!i.dueOn && i.dueOn < today();

export function StatusBadge({ invoice }: { invoice: Pick<Invoice, 'status' | 'dueOn'> }) {
  if (isOverdue(invoice)) return <Badge variant="outline" className="border-destructive/40 text-destructive">Overdue</Badge>;
  return <Badge variant={VARIANT[invoice.status]}>{STATUS_LABEL[invoice.status]}</Badge>;
}

/** A yyyy-mm-dd date in the reader's format. */
export const day = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString();
