/** Paise (1/100 of the unit) as money in the given currency, e.g. ₹73,145.84. Name the locale where the server writes it too: the visitor's may differ. */
export function formatMoney(paise: number, currency: string, locale?: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(paise / 100);
  } catch {
    return `${currency} ${(paise / 100).toFixed(2)}`;
  }
}

/** What someone typed as a price ("1,499.50") in paise; null if it is not a price. */
export function parseMoney(text: string): number | null {
  const clean = text.replace(/[,\s]/g, '');
  if (!/^\d+(\.\d{0,2})?$/.test(clean)) return null;
  return Math.round(Number(clean) * 100);
}

/** Shown as P-0001. */
export const proposalNumber = (n: number) => `P-${String(n).padStart(4, '0')}`;
