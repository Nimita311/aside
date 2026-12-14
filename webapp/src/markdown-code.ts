import type { MarkedExtension } from 'marked';
import { escapeHtml } from './search';
import type { DiagramOptions } from './diagrams';

const highlighted = new WeakSet<HTMLElement>();

// Only load the grammar bundle for labeled source. A missing grammar or a
// failed chunk leaves the original, already sanitized source in place.
export async function highlightCode(root: HTMLElement, options: DiagramOptions): Promise<void> {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>('pre > code[class*="language-"]')).filter(code =>
    !highlighted.has(code) && !code.children.length && (code.textContent?.length ?? 0) <= 50_000 &&
    !code.matches('.language-mermaid, .language-math, .language-stl, .language-geojson, .language-topojson'));
  if (!blocks.length) return;
  const hljs = await import('highlight.js/lib/common').then(module => module.default).catch(() => null);
  if (!hljs || !root.isConnected || options.current?.() === false) return;
  for (const code of blocks) {
    if (highlighted.has(code) || !root.contains(code)) continue;
    highlighted.add(code);
    const language = /\blanguage-([^\s]+)/.exec(code.className)?.[1];
    if (!language || !hljs.getLanguage(language)) continue;
    const text = code.textContent ?? '';
    try {
      code.innerHTML = hljs.highlight(text, { language, ignoreIllegals: true }).value;
    } catch { code.textContent = text; }
  }
}

// Reserve TeX before emphasis, references or comment line breaks can alter it.
// Keep escaped source as code until the optional renderer succeeds.
export const mathSyntax: MarkedExtension = { extensions: [{
  name: 'displayMath', level: 'block',
  start: source => source.indexOf('\n$$'),
  tokenizer(source) {
    const match = /^ {0,3}\$\$[ \t]*\n?([\s\S]+?)\n?\$\$[ \t]*(?:\n|$)/.exec(source);
    if (match) return { type: 'displayMath', raw: match[0], text: match[1] };
  },
  renderer: token => `<pre><code class="language-math">${escapeHtml(token.text)}</code></pre>\n`,
}, {
  name: 'inlineMath', level: 'inline',
  start: source => source.indexOf('$'),
  tokenizer(source) {
    if (this.lexer.state.inRawBlock) return;
    const quoted = /^\$`([^`\n]+)`\$/.exec(source);
    if (quoted) return { type: 'inlineMath', raw: quoted[0], text: quoted[1] };
    const match = /^\$(?![\s$])((?:\\[^\n]|[^$\\\n])+?)(?<!\s)\$(?![\d$])/.exec(source);
    if (match) return { type: 'inlineMath', raw: match[0], text: match[1] };
  },
  renderer: token => `<code class="inline-math">${escapeHtml(token.text)}</code>`,
}] };

export async function renderMath(root: HTMLElement, options: DiagramOptions): Promise<void> {
  const formulas = root.querySelectorAll<HTMLElement>('code.inline-math, pre > code.language-math');
  if (!formulas.length) return;
  const katex = await import('katex').then(module => module.default).catch(() => null);
  if (!katex || !root.isConnected || options.current?.() === false) return;
  const replacements: [Element, HTMLElement][] = [];
  for (const code of formulas) {
    const source = code.textContent ?? '';
    if (source.length > 10_000 || code.children.length) continue;
    const display = code.parentElement?.tagName === 'PRE';
    const host = document.createElement(display ? 'div' : 'span');
    host.className = display ? 'display-math' : 'inline-math';
    try {
      // Native MathML uses the reader's fonts and requires no authored styles,
      // remote fonts or HTML extensions.
      katex.render(source, host, { output: 'mathml', displayMode: display, trust: false,
        maxExpand: 500, maxSize: 20, throwOnError: true, strict: 'error' });
      replacements.push([display ? code.parentElement! : code, host]);
    } catch { /* Preserve readable source for invalid or unsupported TeX. */ }
  }
  if (replacements.length) (options.commit ?? (paint => paint()))(() => {
    for (const [node, host] of replacements) if (root.contains(node)) node.replaceWith(host);
  });
}
