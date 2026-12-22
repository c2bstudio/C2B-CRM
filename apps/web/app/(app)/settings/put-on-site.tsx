import { useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';

/** The code and the address that put a form or a booking page in front of visitors. */
export function PutOnSite({ what, name, link: path, code }: { what: string; name: string; link: string; code: string }) {
  const [copied, setCopied] = useState<string | null>(null);
  const origin = window.location.origin;
  const link = origin + path;
  const quoted = name.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  const items = [
    { key: 'embed', label: 'Code for your website', text: `<script src="${origin}/embed.js" ${code} data-title="${quoted}" async></script>` },
    { key: 'link', label: `Or share the ${what}’s own page`, text: link },
  ];
  async function copy(key: string, text: string) {
    (document.getElementById(`copy-${key}`) as HTMLInputElement | null)?.select();
    // Without clipboard access the text stays selected, ready to copy by hand.
    await navigator.clipboard?.writeText(text).then(() => setCopied(key), () => {});
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Put it on your website</CardTitle>
        <CardDescription>Paste the code where the {what} should appear. A site with a strict content policy must allow {origin} for scripts and frames.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {items.map((i) => (
          <div key={i.key} className="flex items-end gap-2">
            <Field label={i.label} htmlFor={`copy-${i.key}`} className="min-w-0 flex-1"><Input id={`copy-${i.key}`} readOnly value={i.text} onFocus={(e) => e.target.select()} className="font-mono text-xs" /></Field>
            <Button type="button" variant="outline" size="icon" aria-label={`Copy: ${i.label}`} onClick={() => void copy(i.key, i.text)}>{copied === i.key ? <Check /> : <Copy />}</Button>
          </div>
        ))}
        <Button asChild variant="outline" className="w-fit"><a href={link} target="_blank" rel="noreferrer"><ExternalLink /> Open the {what}</a></Button>
      </CardContent>
    </Card>
  );
}
