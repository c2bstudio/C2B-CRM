import type { Task, TaskEntity } from '@c2b/schemas';

const PATHS: Record<TaskEntity, string> = {
  contact: '/contacts/', company: '/companies/', lead: '/leads/', deal: '/deals?deal=', project: '/projects/', quote: '/proposals/', invoice: '/invoices/',
};
export const taskHref = (t: Task) => (t.link ? `${PATHS[t.link.entity]}${t.link.id}` : '/tasks');

/** "Today, 10:30", "Fri, 25 Dec"… The API already gives the day and time on the reader's clock. */
export function dueText(t: Task): string | null {
  if (!t.dueOn) return null;
  // Written and read as UTC, so this browser's own clock changes never move it.
  const at = new Date(`${t.dueOn}T${t.dueTime ?? '00:00'}:00Z`);
  const day = t.bucket === 'today' ? 'Today'
    : at.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC', ...(at.getUTCFullYear() !== new Date().getFullYear() && { year: 'numeric' }) });
  return t.dueTime ? `${day}, ${at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })}` : day;
}
