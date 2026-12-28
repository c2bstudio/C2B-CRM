import { cache } from 'react';
import { headers } from 'next/headers';
import type { HostPage } from '@c2b/schemas';
import { hostPage, OWN_ORIGIN } from './host-page';
import { OURS, type PageBrand } from './brand';

/** The brand of the page being made, from the domain and the id in its address (see proxy.ts). */
export const pageBrand = cache(async (): Promise<PageBrand> => {
  if (!OWN_ORIGIN) return OURS; // reading the headers would stop these pages being made in advance
  const h = await headers();
  const [host, page] = [h.get('x-crm-host'), h.get('x-crm-page')];
  if (!host && !page) return OURS;
  let said: HostPage | null = null;
  try { said = await hostPage(host, page); } catch { /* our own look is better than no page */ }
  if (!said?.brand) return { ...OURS, custom: !!host };
  const q = host || !page ? '' : `?page=${page}`;
  return { name: said.brand.name, color: said.brand.color, logo: said.brand.logo ? `/brand/logo${q}` : null, icon: `/brand/icon${q}`, custom: !!host };
});
