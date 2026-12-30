import Link from 'next/link';
import { Button } from '@c2b/ui/button';
import { pageBrand } from '@/lib/page-brand';

const STATUS = process.env.NEXT_PUBLIC_STATUS_URL;
const link = 'underline-offset-4 hover:underline';

/** The website around the app. At an agency's own domain only its help pages show, without our plans. */
export default async function SiteLayout({ children }: { children: React.ReactNode }) {
  const brand = await pageBrand();
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="border-b bg-card">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3">
          <Link href={brand.custom ? '/guide' : '/welcome'} className="min-w-0 max-w-full text-lg font-semibold [overflow-wrap:anywhere]">{brand.name}</Link>
          <nav aria-label="Website" className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm font-medium">
            {!brand.custom && <Link href="/pricing" className={link}>Pricing</Link>}
            <Link href="/guide" className={link}>Help</Link>
            <Link href="/sign-in" className={link}>Sign in</Link>
            {!brand.custom && <Button asChild size="sm"><Link href="/sign-up">Start free</Link></Button>}
          </nav>
        </div>
      </header>
      <div className="flex-1">{children}</div>
      <footer className="border-t">
        <div className="mx-auto flex max-w-6xl flex-wrap justify-between gap-x-6 gap-y-3 px-4 py-8 text-sm text-muted-foreground">
          <p className="min-w-0 max-w-full [overflow-wrap:anywhere]">{brand.name}</p>
          <ul className="flex flex-wrap gap-x-5 gap-y-2">
            <li><Link href="/guide" className={link}>Help centre</Link></li>
            <li><Link href="/changelog" className={link}>What&apos;s new</Link></li>
            <li><Link href="/developers" className={link}>API</Link></li>
            {STATUS && !brand.custom && <li><a href={STATUS} className={link}>Status</a></li>}
          </ul>
        </div>
      </footer>
    </div>
  );
}
