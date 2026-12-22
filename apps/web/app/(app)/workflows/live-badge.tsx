import { Badge } from '@c2b/ui/badge';

export const LiveBadge = ({ live }: { live: boolean }) => <Badge variant={live ? 'success' : 'outline'}>{live ? 'On' : 'Off'}</Badge>;
