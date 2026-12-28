'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Domain, LandingPageSummary, SiteDomain } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { DomainCard } from '../../domain-card';

/** The workspace's own address for its landing pages, forms and booking pages. */
export function SiteDomainCard({ pages }: { pages: LandingPageSummary[] }) {
  const [data, setData] = useState<SiteDomain | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    setError(null);
    try {
      const next = await api<SiteDomain>('/v1/domains/site');
      if (mine === latest.current) setData(next);
    } catch (err) {
      if (mine === latest.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => { void load(); return () => { latest.current++; }; }, [load]);

  if (!data) return error ? <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error} <Button variant="outline" size="sm" onClick={() => void load()}>Try again</Button></div> : null;
  const { domain } = data;
  if (!data.on && !domain) return null; // nothing anyone here can do about it
  const show = (next: Domain | null) => setData((d) => d && { ...d, domain: next });
  const home = (pageId: string) => api<Domain>(`/v1/domains/${domain!.id}`, { method: 'PATCH', body: { pageId: pageId || null, was: domain!.pageId } });
  const first = pages.find((p) => p.id === domain?.pageId);
  return (
    <DomainCard kind="site" title="Your own domain" about="Your landing pages, forms and booking pages open at your address, such as www.yourbusiness.in." example="www.yourbusiness.in"
      off={data.allowed ? null : 'This comes with every paid plan.'} stopped={data.allowed ? null : 'Your plan no longer includes this, so the domain does not open now. It works again by itself with a paid plan.'} domain={domain} onChange={show}>{(busy, act) => (<>
      <Field label="First page" htmlFor="site-home">
        <NativeSelect id="site-home" value={domain?.pageId ?? ''} disabled={busy} onChange={(e) => { const pageId = e.target.value; void act(() => home(pageId)); }}>
          <option value="">None</option>
          {domain?.pageId && !first && <option value={domain.pageId}>A page that was deleted</option>}
          {pages.map((p) => <option key={p.id} value={p.id}>{p.title}{p.publishedAt ? '' : ' (draft)'}</option>)}
        </NativeSelect>
      </Field>
      <p className="text-sm text-muted-foreground">{!domain?.pageId ? 'Without one, the bare address shows “Nothing is connected”.' : !first ? 'That page was deleted: choose another, or visitors see nothing.' : !first.publishedAt ? 'This page is a draft: publish it, or visitors see nothing.' : 'Visitors to the bare address see this page.'} Your other pages open at the same address with the end of their link.</p>
    </>)}</DomainCard>
  );
}
