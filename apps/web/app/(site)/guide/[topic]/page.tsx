import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { TOPICS } from '@/lib/guide';

type Props = { params: Promise<{ topic: string }> };
const find = async (params: Props['params']) => { const { topic } = await params; return TOPICS.find((t) => t.id === topic); };

export const generateStaticParams = () => TOPICS.map((t) => ({ topic: t.id }));
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const t = await find(params);
  return t ? { title: t.title, description: t.intro, alternates: { canonical: `/guide/${t.id}` } } : {};
}

export default async function TopicPage({ params }: Props) {
  const t = await find(params);
  if (!t) notFound();
  const others = TOPICS.filter((o) => o.group === t.group && o !== t);
  return (
    <main className="mx-auto grid max-w-2xl gap-8 px-4 py-12">
      <header>
        <Link href="/guide" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Help centre</Link>
        <h1 className="mt-3 text-3xl font-semibold text-balance">{t.title}</h1><p className="mt-2 text-muted-foreground">{t.intro}</p>
      </header>
      <ol className="grid list-decimal gap-3 pl-5 leading-relaxed marker:font-semibold">{t.steps.map((s) => <li key={s} className="pl-1">{s}</li>)}</ol>
      {t.questions?.map(([q, a]) => <section key={q} className="grid gap-1"><h2 className="font-semibold">{q}</h2><p className="leading-relaxed">{a}</p></section>)}
      {others.length > 0 && <nav aria-label="Related" className="border-t pt-6"><h2 className="font-semibold">Related</h2><ul className="mt-2 grid gap-2">{others.map((o) => <li key={o.id}><Link href={`/guide/${o.id}`} className="underline decoration-brand underline-offset-4">{o.title}</Link></li>)}</ul></nav>}
    </main>
  );
}
