const pad = (n: number) => String(n).padStart(2, '0');
/** A date as the API takes it, on this device's calendar. */
export const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** India's financial year starts in April. */
export function ranges(now: Date) {
  const y = now.getFullYear();
  const m = now.getMonth();
  const fy = m >= 3 ? y : y - 1;
  return {
    fy: ['This financial year', day(new Date(fy, 3, 1)), day(new Date(fy + 1, 2, 31))],
    lastFy: ['Last financial year', day(new Date(fy - 1, 3, 1)), day(new Date(fy, 2, 31))],
    month: ['This month', day(new Date(y, m, 1)), day(new Date(y, m + 1, 0))],
    lastMonth: ['Last month', day(new Date(y, m - 1, 1)), day(new Date(y, m, 0))],
    days90: ['Last 90 days', day(new Date(y, m, now.getDate() - 89)), day(now)],
  } as const;
}
