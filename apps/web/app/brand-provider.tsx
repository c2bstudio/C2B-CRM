'use client';

import { createContext, useContext } from 'react';
import { OURS, type PageBrand } from '@/lib/brand';

const BrandContext = createContext<PageBrand>(OURS);
export function BrandProvider({ brand, children }: { brand: PageBrand; children: React.ReactNode }) {
  return <BrandContext.Provider value={brand}>{children}</BrandContext.Provider>;
}
/** Whose name this page carries. */
export const useBrand = () => useContext(BrandContext);
