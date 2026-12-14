// npm run test:gfm after npx playwright install chromium --only-shell.
// Pass a saved https://github.github.com/gfm/ HTML file for an offline run.
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';

async function fetchSpec() {
  const response = await fetch('https://github.github.com/gfm/');
  if (!response.ok) throw new Error(`GFM specification returned HTTP ${response.status}`);
  return response.text();
}
const html = process.argv[2] ? await readFile(process.argv[2], 'utf8') : await fetchSpec();
const bundle = await build({
  entryPoints: ['test/gfm-browser.ts'], bundle: true, write: false, platform: 'browser',
  format: 'iife', globalName: 'gfm', external: ['mermaid', 'katex', 'highlight.js/lib/common'],
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  // The examples contain raw HTML and links. Never load external resources.
  await page.route('**/*', route => route.abort());
  await page.setContent('<!doctype html><body></body>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const { count, extensions, failures } = await page.evaluate(source => window.gfm.compare(source), html);
  console.log(`${count} GFM examples × 2 views, ${failures.length} unexpected differences`);
  console.log(`Extended autolinks checked separately for core examples ${extensions.join(', ')}.`);
  for (const failure of failures) console.error(failure);
  if (failures.length) process.exitCode = 1;
} finally {
  await browser.close();
}
