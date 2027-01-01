import type { CSSProperties } from 'react';

/** What a page calls itself and looks like. The pictures are addresses on the same site. */
export interface PageBrand { name: string; color: string | null; logo: string | null; icon: string | null; /** At a customer's own domain. */ custom: boolean }
export const OURS: PageBrand = { name: 'C2B CRM', color: null, logo: null, icon: null, custom: false };

const light = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** WCAG contrast between two colours, from 1 to 21. */
export const contrast = (a: string, b: string) => { const [x, y] = [light(a), light(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const PAGE = '#f2f4f8';
const INK = '#10172a';

/** The colour as text on our pages: darkened until it can be read. */
export function readable(color: string): string {
  let c = color;
  for (let i = 0; i < 40 && contrast(c, PAGE) < 4.5; i++) c = `#${[1, 3, 5].map((at) => Math.floor(parseInt(c.slice(at, at + 2), 16) * 0.93).toString(16).padStart(2, '0')).join('')}`;
  return c;
}
export function textOn(color: string): string {
  const best = contrast(color, '#ffffff') >= contrast(color, INK) ? '#ffffff' : INK;
  return contrast(color, best) >= 4.5 ? best : '#000000'; // for the greys in between only black can be read
}

/** The colour under the pointer: an eighth further from the text on it, so that stays readable. */
export function hoverOf(color: string): string {
  const to = textOn(color) === '#ffffff' ? 0 : 255;
  return `#${[1, 3, 5].map((at) => { const c = parseInt(color.slice(at, at + 2), 16); return Math.round(c + (to - c) / 8).toString(16).padStart(2, '0'); }).join('')}`;
}

/** The colours of packages/ui/src/styles.css that follow the brand. */
export function brandVars(color: string | null): CSSProperties {
  if (!color) return {};
  return { '--primary': color, '--primary-foreground': textOn(color), '--primary-hover': hoverOf(color), '--brand': color, '--brand-strong': readable(color), '--brand-foreground': textOn(color), '--ring': readable(color) } as CSSProperties;
}
