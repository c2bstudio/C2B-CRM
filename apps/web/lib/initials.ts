/**
 * Up to two letters for an avatar: "Priya Nair" → "PN", "𠮷田 太郎" → "𠮷太".
 * Takes whole code points, so characters outside the basic plane stay intact.
 */
export const initials = (name: string) =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => [...w][0]!.toUpperCase()).join('') || '?';
