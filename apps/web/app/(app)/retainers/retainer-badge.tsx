import type { Retainer } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';

export function RetainerBadge({ retainer: r }: { retainer: Retainer }) {
  if (r.failing && r.status === 'active') return <Badge variant="outline" className="border-destructive/40 text-destructive">Trying again</Badge>;
  return r.status === 'active' ? <Badge variant="brand">Active</Badge> : <Badge variant="outline">{r.status === 'paused' ? 'Paused' : 'Ended'}</Badge>;
}
