import type { ProjectStatus } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';

export const STATUS_LABEL: Record<ProjectStatus, string> = { planning: 'Planning', active: 'Active', on_hold: 'On hold', done: 'Done' };
const VARIANT = { planning: 'outline', active: 'brand', on_hold: 'secondary', done: 'success' } as const;

export function StatusBadge({ status }: { status: ProjectStatus }) {
  return <Badge variant={VARIANT[status]}>{STATUS_LABEL[status]}</Badge>;
}

/** A bar with the percent beside it; the number is what screen readers get. */
export function Progress({ value, className = '' }: { value: number; className?: string }) {
  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <div role="progressbar" aria-valuenow={value} aria-valuemin={0} aria-valuemax={100} aria-label="Progress"
        className="h-1.5 min-w-16 flex-1 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-brand transition-[width]" style={{ width: `${value}%` }} />
      </div>
      <span className="w-9 text-right text-xs tabular-nums text-muted-foreground">{value}%</span>
    </div>
  );
}

/** A plain date (yyyy-mm-dd) in the reader's format, without time-zone shifts. */
export const day = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString();
