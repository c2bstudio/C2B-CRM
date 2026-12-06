/**
 * Renders the C2B CRM documents in docs/src/*.html to PDF with headless Chrome.
 *
 *   node docs/src/build.mjs            build all documents
 *   node docs/src/build.mjs valuation  build only documents whose file name contains "valuation"
 *
 * PDFs are written to docs/pdf/. Set CHROME_PATH to override the browser.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, '..', 'pdf');

const DOCS = [
  { src: 'crm-market-analysis.html', out: 'C2B-CRM-1-Market-Analysis.pdf' },
  { src: 'crm-system-architecture.html', out: 'C2B-CRM-2-System-Architecture.pdf' },
  { src: 'crm-valuation.html', out: 'C2B-CRM-3-Valuation-Business-Plan.pdf' },
  { src: 'crm-implementation-plan.html', out: 'C2B-CRM-4-Implementation-Plan.pdf' },
  { src: 'crm-technical-design.html', out: 'C2B-CRM-5-Technical-Design.pdf' },
  { src: 'crm-data-model.html', out: 'C2B-CRM-6-Data-Model-Tech-Stack.pdf' },
];

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

const chrome = CANDIDATES.find((p) => existsSync(p));
if (!chrome) {
  console.error('Chrome/Edge not found. Set CHROME_PATH to a Chromium-based browser (v131+).');
  process.exit(1);
}

const only = process.argv.slice(2);
const profile = mkdtempSync(path.join(tmpdir(), 'crm-pdf-'));
mkdirSync(outDir, { recursive: true });

try {
  for (const doc of DOCS) {
    if (only.length && !only.some((o) => doc.src.includes(o))) continue;
    const input = pathToFileURL(path.join(here, doc.src)).href;
    const output = path.join(outDir, doc.out);
    execFileSync(chrome, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      `--user-data-dir=${profile}`,
      '--allow-file-access-from-files',
      '--no-pdf-header-footer',
      '--virtual-time-budget=4000',
      `--print-to-pdf=${output}`,
      input,
    ], { stdio: 'ignore' });
    console.log(`✓ docs/pdf/${doc.out}`);
  }
} finally {
  rmSync(profile, { recursive: true, force: true });
}
