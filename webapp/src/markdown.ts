import { escapeHtml } from './search';
import { nameToEmoji } from 'gemoji';
import GithubSlugger, { slug } from 'github-slugger';
import { safeDecode } from '../lib/types';
import { Tokenizer, type MarkedExtension, type Renderer, type Token } from 'marked';

const alerts = {
  note: 'M8 7v5 M8 4v.5 M15 8a7 7 0 1 1-14 0 7 7 0 1 1 14 0',
  tip: 'M6 12h4 M7 15h2 M6 10C6 8 3 8 3 5.5a5 5 0 0 1 10 0C13 8 10 8 10 10',
  important: 'M2 1h12v10H7l-4 4v-4H2z M8 4v3 M8 9v.2',
  warning: 'M8 1 15 14H1z M8 6v3 M8 11v.3',
  caution: 'M5 1h6l4 4v6l-4 4H5l-4-4V5z M8 4v5 M8 11v.5',
};

const marker = /^ {0,3}>[ \t]?\[!(note|tip|important|warning|caution)\][ \t]*(?=\n|$)/i;

// Remove the marker before block parsing. Otherwise a following rule can turn
// it into a Setext heading, or a matching link definition can consume it.
export const alertSyntax: MarkedExtension = { tokenizer: {
  blockquote(source) {
    const match = marker.exec(source);
    if (!match) return false;
    const quote = Tokenizer.prototype.blockquote.call(this, '>' + source.slice(match[0].length));
    if (!quote) return false;
    quote.raw = match[0] + quote.raw.slice(1);
    return quote;
  },
} };

export function renderAlerts(renderer: Renderer): void {
  const quote = renderer.blockquote.bind(renderer);
  renderer.blockquote = token => {
    const match = marker.exec(token.raw);
    if (!match) return quote(token);
    const kind = match[1].toLowerCase() as keyof typeof alerts;
    const body = renderer.parser.parse(token.tokens);
    const icon = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"><path d="${alerts[kind]}"/></svg>`;
    return `<div class="markdown-alert alert-${kind}"><p class="alert-title">${icon}${kind[0].toUpperCase() + kind.slice(1)}</p>${body}</div>\n`;
  };
}

// Block definitions are collected before Marked lexes inline references. Number
// in reading order and keep all generated IDs local to this copy of the note.
export function footnotes(prefix: string) {
  const definitions = new Map<string, Token[]>();
  let inDefinition = false;
  const notes = new Map<string, { number: number; count: number }>();
  const extension: MarkedExtension = { extensions: [{
    name: 'footnoteDefinition', level: 'block',
    tokenizer(source) {
      if (inDefinition) return;
      const match = /^ {0,3}\[\^([^\]\n]+)\]:[ \t]*([^\n]*(?:\n(?:\n* {4}|\t)[^\n]*)*)/.exec(source);
      if (!match) return;
      const [, label, body] = match;
      if (!definitions.has(label)) {
        inDefinition = true;
        try { definitions.set(label, this.lexer.blockTokens(body.replace(/\n(?: {4}|\t)/g, '\n'), [])); }
        finally { inDefinition = false; }
      }
      return { type: 'footnoteDefinition', raw: match[0] };
    },
    renderer: () => '',
  }, {
    name: 'footnoteReference', level: 'inline',
    tokenizer(source) {
      const match = /^\[\^([^\]\n]+)\]/.exec(source);
      if (!match || this.lexer.state.inRawBlock || this.lexer.state.inLink || !definitions.has(match[1])) return;
      return { type: 'footnoteReference', raw: match[0], label: match[1] };
    },
    renderer({ label }) {
      const note = notes.get(label) ?? { number: notes.size + 1, count: 0 };
      notes.set(label, note);
      const id = `${prefix}-${note.number}`;
      return `<sup><a id="${id}-ref-${++note.count}" href="#${id}" aria-label="Footnote ${note.number}">${note.number}</a></sup>`;
    },
  }] };
  function render(renderer: Renderer): string {
    if (!notes.size) return '';
    // Definitions can reference other notes, including earlier ones.
    const bodies = new Map<string, string>();
    for (const label of notes.keys()) bodies.set(label, renderer.parser.parse(definitions.get(label)!).trimEnd());
    const list = Array.from(notes, ([label, { number, count }]) => {
      const id = `${prefix}-${number}`;
      const links = Array.from({ length: count }, (_, i) =>
        `<a href="#${id}-ref-${i + 1}" aria-label="Back to reference ${number}.${i + 1}">↩︎${i ? `<sup>${i + 1}</sup>` : ''}</a>`).join(' ');
      const body = bodies.get(label)!;
      return `<li id="${id}">${body.endsWith('</p>') ? body.slice(0, -4) + ' ' + links + '</p>' : body + ' ' + links}</li>`;
    });
    return `<section class="footnotes" aria-label="Footnotes"><ol>${list.join('')}</ol></section>`;
  }
  return { extension, render };
}

export function jumpToSection(target: HTMLElement): void {
  for (let parent = target.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  if (!target.matches('a[href]')) target.tabIndex = -1;
  const panel = target.closest('.side-panel-body');
  if (panel) target.style.scrollMarginTop = getComputedStyle(panel).paddingTop;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'start' });
}

// A readable fragment belongs to one Markdown body. The same section can
// appear in several cards and in the open reader at the same time.
export function prepareHeadings(root: HTMLElement, prefix: string, literalHash: string): Map<string, HTMLElement> {
  const slugs = new GithubSlugger();
  const sections = new Map<string, HTMLElement>();
  for (const heading of root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
    if (heading.closest('pre, code, a, svg')) continue;
    const label = (heading.textContent ?? '').replaceAll(literalHash, '#').trim();
    const name = slugs.slug(slug(label) || 'section');
    if (heading.id) heading.dataset.markdownAlias = heading.id;
    heading.id = `${prefix}-heading-${name}`;
    heading.dataset.markdownSection = name;
    sections.set(name, heading);
    const anchor = document.createElement('a');
    anchor.className = 'heading-link';
    anchor.setAttribute('href', '#' + encodeURIComponent(name));
    anchor.setAttribute('aria-label', `Link to ${label || 'section'}`);
    anchor.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="m6 10 4-4 M5 7 2 10a3 3 0 0 0 4 4l3-3 M7 5l3-3a3 3 0 0 1 4 4l-3 3"/></svg>';
    heading.append(anchor);
  }
  for (const heading of sections.values()) {
    const alias = heading.dataset.markdownAlias;
    if (alias && !sections.has(alias)) sections.set(alias, heading);
  }
  return sections;
}

export function sectionTarget(root: Element | null, hash: string): HTMLElement | undefined {
  if (!root || !hash.startsWith('#')) return;
  if (hash.startsWith('#region/')) {
    const id = safeDecode(hash.slice('#region/'.length));
    // HTML repair can turn invalid attributes into a second matching ID.
    const matches = [...root.querySelectorAll<HTMLElement>('[data-region]')].filter(node =>
      !node.closest('[data-region-embed]') && node.dataset.region === id);
    return matches.length === 1 ? matches[0] : undefined;
  }
  const name = safeDecode(hash.slice(1));
  const headings = [...root.querySelectorAll<HTMLElement>('[data-markdown-section]')].filter(node => !node.closest('[data-region-embed]'));
  return headings.find(node => node.dataset.markdownSection === name) ?? headings.find(node => node.dataset.markdownAlias === name);
}

export const emojiSyntax: MarkedExtension = { extensions: [{
  name: 'emoji', level: 'inline',
  start: source => source.search(/:[\w+-]+:/),
  tokenizer(source) {
    const match = /^:([\w+-]+):/.exec(source);
    if (!match || this.lexer.state.inRawBlock || !Object.hasOwn(nameToEmoji, match[1])) return;
    return { type: 'emoji', raw: match[0], text: nameToEmoji[match[1]] };
  },
  renderer: token => token.text,
}] };

export const inlineHtml: MarkedExtension = { extensions: [{
  // Keep a complete inline raw-text element together so DOMPurify removes
  // its contents too, including styles inside authored SVG.
  name: 'rawText', level: 'inline',
  tokenizer(source) {
    const match = /^<(style|script|textarea|title|xmp|noembed|noframes)(?=[\s>])[^>]*>[\s\S]*?<\/\1\s*>/i.exec(source);
    if (match) return { type: 'rawText', raw: match[0] };
  },
  renderer: token => /^<(style|script)\b/i.test(token.raw) ? token.raw : escapeHtml(token.raw),
}, {
  // Do not turn a URL inside a failed angle autolink into a bare link.
  name: 'invalidAutolink', level: 'inline',
  tokenizer(source) {
    const match = /^<[ \t]*(?:https?|ftp):\/\/[^<>\n]*>/i.exec(source);
    if (match && /\s/.test(match[0])) return { type: 'invalidAutolink', raw: match[0] };
  },
  renderer: token => escapeHtml(token.raw),
}] };

export function renderHtml(renderer: Renderer): void {
  renderer.html = token => {
    if (!token.block && token.text.startsWith('<!--')) {
      const body = token.text.slice(4, -3);
      if (token.text.length < 7 || /^(?:>|->)|--|-$/.test(body)) return escapeHtml(token.text);
    }
    // Keep complete style/script blocks for DOMPurify to discard. Stray
    // raw-text tags must not swallow subsequent Markdown. Aside handles
    // iframe sources separately inside the inert, sanitized template.
    const html = token.text.replace(/<(textarea|title|xmp|noembed|noframes)(?=[\s>])[^>]*>[\s\S]*?<\/\1\s*>/gi, escapeHtml)
      .replace(/<(\/?)(title|textarea|xmp|noembed|noframes|plaintext|style|script)(?=[\s/>])/gi,
        (tag, _slash, name) => /^(style|script)$/i.test(name) && token.block ? tag : '&lt;' + tag.slice(1));
    return token.block && !html.endsWith('\n') ? html + '\n' : html;
  };
}
