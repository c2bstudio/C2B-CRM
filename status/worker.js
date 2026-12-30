/**
 * The public status page. It runs on Cloudflare, away from our servers, so it still answers when they do not.
 * It asks the app and the API whether they work, at most once every 30 seconds.
 */
const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function works(url, fetcher) {
  try {
    const res = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'status-page' } });
    await res.body?.cancel();
    return res.ok;
  } catch { return false; }
}

/** Once more before saying something is down: one lost request is not an incident. */
const check = async (url, fetcher) => (await works(url, fetcher)) || works(url, fetcher);

export async function look(env, fetcher = fetch) {
  const parts = [
    { name: 'App', about: 'Signing in, pages and the client portal', url: `${env.WEB_URL}/up` },
    { name: 'Data and messages', about: 'Records, forms, chat and the API', url: `${env.API_URL}/health` },
  ];
  const up = await Promise.all(parts.map((p) => check(p.url, fetcher)));
  return parts.map((p, i) => ({ name: p.name, about: p.about, up: up[i] }));
}

export function page(parts, env, at = new Date()) {
  const down = parts.filter((p) => !p.up);
  const headline = !down.length ? 'Everything works' : down.length === parts.length ? 'The CRM is down' : 'Part of the CRM is down';
  const time = at.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  const name = escape(env.NAME || 'C2B CRM');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="60">
<title>${headline}: ${name} status</title>
<style>
body { margin: 0; background: #f6f4ef; color: #141414; font: 1rem/1.5 system-ui, sans-serif; }
main { max-width: 40rem; margin: 0 auto; padding: 3rem 1rem; }
h1 { margin: .25rem 0 1.5rem; font-size: 2rem; line-height: 1.15; color: ${down.length ? '#b42318' : '#1f7a4d'}; }
p { margin: 0; } a { color: inherit; } .quiet { color: #6b665d; font-size: .875rem; }
.notice { margin-bottom: 1.5rem; padding: 1rem; border-left: 4px solid #cc3500; background: #fff; white-space: pre-line; }
ul { margin: 0 0 1.5rem; padding: 0; list-style: none; background: #fff; border: 1px solid #e4e1da; border-radius: 6px; }
li { display: flex; justify-content: space-between; gap: 1rem; padding: 1rem; } li + li { border-top: 1px solid #e4e1da; }
.state { flex-shrink: 0; font-weight: 600; } .up { color: #1f7a4d; } .down { color: #b42318; }
</style>
</head>
<body><main>
<p><a href="${escape(env.WEB_URL)}">${name}</a></p>
<h1>${headline}</h1>
${env.NOTICE ? `<p class="notice">${escape(env.NOTICE)}</p>` : ''}
<ul>${parts.map((p) => `<li><div><strong>${p.name}</strong><p class="quiet">${p.about}</p></div><span class="state ${p.up ? 'up' : 'down'}">${p.up ? 'Works' : 'Down'}</span></li>`).join('')}</ul>
<p class="quiet">Checked ${escape(time)}, India time. This page looks again every minute.</p>
</main></body></html>`;
}

const FRESH = 30_000;
let last = null;
let gen = 0;

export default {
  async fetch(req, env) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
    if (new URL(req.url).pathname !== '/') return new Response('Not found', { status: 404 });
    if (!last || Date.now() - last.at > FRESH) {
      const mine = ++gen;
      const at = Date.now();
      const parts = await look(env);
      if (!last || mine > last.gen) last = { gen: mine, at, parts };
    }
    return new Response(page(last.parts, env, new Date(last.at)), {
      headers: {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=30', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
        'strict-transport-security': 'max-age=31536000',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      },
    });
  },
};
