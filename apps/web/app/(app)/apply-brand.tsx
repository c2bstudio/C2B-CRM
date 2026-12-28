'use client';

import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import type { Me } from '@c2b/schemas';
import { brandVars, OURS } from '@/lib/brand';
import { useBrand } from '../brand-provider';

/** At our own address the page does not know whose workspace it shows until someone is signed in: this puts the agency's name, icon and colours on then. */
export function ApplyBrand({ me }: { me: Me }) {
  const path = usePathname();
  const page = useBrand();
  const mine = me.brand;
  const color = mine?.color ?? null;
  const id = me.workspace.id;
  useEffect(() => {
    const vars = brandVars(color) as Record<string, string>;
    const root = document.documentElement;
    for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
    return () => { for (const k of Object.keys(vars)) root.style.removeProperty(k); };
  }, [color]);
  const name = mine?.name ?? OURS.name;
  useEffect(() => {
    if (page.icon) return; // made in the brand already
    if (!mine) return;
    const had = document.title;
    const title = had.replaceAll(OURS.name, name);
    document.title = title;
    const icons = [...document.querySelectorAll<HTMLLinkElement>('link[rel="icon"], link[rel="apple-touch-icon"]')].map((link) => ({ link, href: link.href }));
    for (const { link } of icons) link.href = `/brand/icon?page=portal/${id}`;
    return () => {
      if (document.title === title) document.title = had; // else the next page has set its own
      for (const { link, href } of icons) link.href = href;
    };
  }, [name, id, mine, page.icon, path]);
  return null;
}
