import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const all = (text: string, rx: RegExp) => [...text.matchAll(rx)].map((m) => m[1]!);

// A secret that is missing in one of the three stops the deploy after the migrations have run.
it('hands every secret of the deploy on, once', () => {
  // "- NAME", "- NAME:WHERE_IT_IS_FROM", each perhaps with a comment.
  const wanted = new Set(all(read('config/deploy.yml'), /^\s+- (?:[A-Z][A-Z0-9_]+:)?([A-Z][A-Z0-9_]+)[ \t]*(?:#.*)?$/gm));
  const lines = read('.kamal/secrets');
  const given = all(lines, /^([A-Z][A-Z0-9_]+)=/gm);
  const env = all(read('.github/workflows/deploy.yml'), /^\s+([A-Z][A-Z0-9_]+): /gm);
  for (const k of ['AWS_ACCESS_KEY_ID', 'CLOUDFLARE_API_TOKEN', 'WORKER_DATABASE_URL']) expect(wanted).toContain(k);
  expect([...wanted].filter((k) => !given.includes(k))).toEqual([]);
  expect(given.filter((k, i) => given.indexOf(k) !== i)).toEqual([]);
  expect(all(lines, /=\$([A-Z][A-Z0-9_]+)\s*$/gm).filter((k) => !env.includes(k))).toEqual([]);
});

it('names every setting of the deploy in the README', () => {
  const wanted = new Set(all(read('.github/workflows/deploy.yml'), /\b(?:vars|secrets)\.([A-Z][A-Z0-9_]+)/g));
  wanted.delete('GITHUB_TOKEN'); // GitHub's own
  const readme = read('README.md');
  expect(wanted.size).toBeGreaterThan(20);
  expect([...wanted].filter((k) => !readme.includes(`\`${k}\``))).toEqual([]);
});
