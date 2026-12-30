'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@c2b/ui/button';
import { Badge } from '@c2b/ui/badge';
import { api, API_URL } from '@/lib/api';
import { errorMessage } from '@/lib/save';

interface Schema { type?: string | string[]; enum?: string[]; const?: unknown; format?: string; anyOf?: Schema[]; items?: Schema; properties?: Record<string, Schema>; required?: string[]; maxLength?: number; description?: string }
interface Operation {
  summary: string; description: string; tags: string[]; parameters: { name: string; in: string; required: boolean; schema: Schema }[];
  requestBody?: { content: { 'application/json': { schema: Schema } } };
}
interface Doc { info: { description: string }; paths: Record<string, Record<string, Operation>>; webhooks: Record<string, { post: Operation }> }

const kind = (s: Schema): string => s.const !== undefined ? JSON.stringify(s.const) : s.enum ? s.enum.join(' | ') : s.anyOf ? [...new Set(s.anyOf.flatMap((x) => kind(x).split(' or ')))].join(' or ')
  : s.type === 'array' ? `list of ${s.items ? kind(s.items) : 'values'}` : `${[s.type ?? 'any'].flat().join(' or ')}${s.format ? ` (${s.format})` : ''}`;

function Fields({ title, rows }: { title: string; rows: { name: string; required: boolean; schema: Schema }[] }) {
  if (!rows.length) return null;
  return (
    <div>
      <h4 className="text-xs font-semibold text-muted-foreground">{title}</h4>
      <ul className="mt-1 grid gap-1 text-sm">
        {rows.map((r) => (
          <li key={r.name} className="min-w-0 break-words"><code className="font-mono text-xs">{r.name}</code>{r.required && <span className="text-xs"> (required)</span>} <span className="text-xs text-muted-foreground">{kind(r.schema)}</span></li>
        ))}
      </ul>
    </div>
  );
}

const CHECK = `import { createHmac, timingSafeEqual } from 'node:crypto';

function fromUs(headers, rawBody, secret) {
  const id = headers['webhook-id'], at = headers['webhook-timestamp'];
  if (Math.abs(Date.now() / 1000 - Number(at)) > 300) return false; // too old
  const key = Buffer.from(secret.replace('whsec_', ''), 'base64');
  const want = Buffer.from('v1,' + createHmac('sha256', key).update(\`\${id}.\${at}.\${rawBody}\`).digest('base64'));
  // For a day after a new secret there is a signature for each: one that matches is enough.
  return (headers['webhook-signature'] ?? '').split(' ').some((one) => {
    const got = Buffer.from(one);
    return got.length === want.length && timingSafeEqual(got, want);
  });
}`;
const CALL = `curl ${API_URL}/v1/leads \\
  -H "Authorization: Bearer <your key>" \\
  -H "Content-Type: application/json" \\
  -d '{"name": "Asha Rao", "email": "asha@example.com"}'`;
const code = 'overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs';

/** The public API, drawn from the document the API itself makes. */
export default function DevelopersPage() {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const gen = useRef(0);
  const load = useCallback(() => {
    const g = ++gen.current;
    setError(null);
    api<Doc>('/v1/openapi.json').then((d) => { if (g === gen.current) setDoc(d); }, (err) => { if (g === gen.current) setError(errorMessage(err)); });
  }, []);
  useEffect(load, [load]);
  const groups = new Map<string, { path: string; method: string; op: Operation }[]>();
  for (const [path, methods] of Object.entries(doc?.paths ?? {})) {
    for (const [method, op] of Object.entries(methods)) groups.set(op.tags[0]!, [...(groups.get(op.tags[0]!) ?? []), { path, method, op }]);
  }
  return (
    <main className="mx-auto grid max-w-3xl grid-cols-1 gap-8 px-4 py-8">
      <header className="grid gap-2">
        <h1 className="text-2xl font-semibold">API and webhooks</h1>
        <p className="text-sm text-muted-foreground">Make a key under Settings › API and webhooks. Keep it on your server or in your automation tool, never in a web page.</p>
      </header>
      <section className="grid gap-3">
        <h2 className="text-lg font-semibold">Your first call</h2>
        <pre className={code}>{CALL}</pre>
        {doc && <p className="text-sm">{doc.info.description}</p>}
        <p className="text-sm">For tools that read OpenAPI: <a className="break-all underline underline-offset-4" href={`${API_URL}/v1/openapi.json`}>{API_URL}/v1/openapi.json</a></p>
      </section>
      <section className="grid gap-3">
        <h2 className="text-lg font-semibold">Zapier and n8n</h2>
        <p className="text-sm">Start an automation when something happens in the CRM, and add or find leads, contacts, companies, deals and tasks from one. Under Settings › API and webhooks press “Set access for Zapier and n8n”, make the key, and give the connector that key and the API address <code className="font-mono text-xs break-all">{API_URL}</code>.</p>
      </section>
      {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error}<Button size="sm" variant="outline" onClick={load}>Try again</Button></div>}
      {!doc && !error && <p className="text-sm text-muted-foreground">Loading the endpoints…</p>}
      {[...groups].map(([tag, ops]) => (
        <section key={tag} className="grid gap-2">
          <h2 className="text-lg font-semibold first-letter:uppercase">{tag}</h2>
          {ops.map(({ path, method, op }) => {
            const body = op.requestBody?.content['application/json'].schema;
            return (
              <details key={method + path} className="rounded-lg border">
                <summary className="flex cursor-pointer flex-wrap items-center gap-2 p-3 text-sm">
                  <Badge variant="outline" className="font-mono uppercase">{method}</Badge>
                  <code className="min-w-0 font-mono text-xs break-all">{path}</code>
                  <span className="text-muted-foreground">{op.summary}</span>
                </summary>
                <div className="grid gap-3 border-t p-3">
                  <p className="text-sm">{op.description}</p>
                  <Fields title="In the address" rows={op.parameters} />
                  {body && <Fields title="In the body (JSON)" rows={Object.entries(body.properties ?? {}).map(([name, schema]) => ({ name, schema, required: body.required?.includes(name) ?? false }))} />}
                </div>
              </details>
            );
          })}
        </section>
      ))}
      {doc && (
        <section className="grid gap-3">
          <h2 className="text-lg font-semibold">Webhooks</h2>
          <p className="text-sm">We POST <code className="font-mono text-xs">{'{ id, type, createdAt, data }'}</code> to your address. Answer with any 2xx within 10 seconds. If you do not, we try again seven more times over about a day; after a day of nothing but failures the webhook is turned off and you get a task about it. The same id can arrive twice, so skip one you have had.</p>
          <ul className="grid gap-1 text-sm">
            {Object.entries(doc.webhooks).map(([event, { post }]) => <li key={event}><code className="font-mono text-xs">{event}</code> <span className="text-muted-foreground">{post.summary}</span></li>)}
          </ul>
          <h3 className="font-semibold">Check that a call is ours</h3>
          <p className="text-sm">Calls are signed as standardwebhooks.com describes, so its libraries work too. In Node, with the body exactly as it arrived:</p>
          <pre className={code}>{CHECK}</pre>
        </section>
      )}
    </main>
  );
}
