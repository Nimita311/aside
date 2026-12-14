import DOMPurify from 'dompurify';
import { renderEntry, renderAssetDetail, type RenderOptions } from '../src/render';

const stamp = '2026-10-04T09:00';
const opts: RenderOptions = {
  now: stamp, nowDate: new Date(stamp), timeFormat: '24h', activeFilter: null,
  expandActions: false, expandProjects: false, resolveName: (_, id) => id, refMarks: () => [],
  onTagClick() {}, onAssetClick() {}, onEntryTimeClick() {}, routeHref: route => '/work/' + route,
  assetFileUrl: path => path,
};

// Compare semantic DOM after browser HTML parsing, not serializer whitespace.
// Preserve all whitespace in code and pre, and ignore only whitespace at
// block boundaries. Entry comments intentionally hard-wrap soft line breaks.
function canonical(root: HTMLElement, timeline: boolean): string {
  for (const node of root.querySelectorAll('.heading-link, .entity-icon')) node.remove();
  for (const node of root.querySelectorAll('.wide-block, .tag-text')) node.replaceWith(...node.childNodes);
  if (timeline) for (const br of root.querySelectorAll('br')) br.replaceWith('\n');
  const block = 'br, p, div, ul, ol, li, blockquote, pre, table, tr, td, th, thead, tbody, hr, h1, h2, h3, h4, h5, h6';
  const isBlock = (node: Node | null) => node instanceof Element && node.matches(block);
  for (const node of root.querySelectorAll<HTMLElement>('*')) {
    if (node.matches('a.asset-link')) node.setAttribute('href', node.dataset.refHover!.slice('asset:'.length) + (node as HTMLAnchorElement).hash);
    for (const attr of ['href', 'src']) {
      const value = node.getAttribute(attr);
      if (!value) continue;
      const path = timeline ? value.replace(/^notes\/2026\//, '') : value;
      try { node.setAttribute(attr, decodeURI(path)); } catch { /* Keep malformed escapes. */ }
    }
    for (const attr of ['id', 'target', 'rel', 'data-ref-hover', 'data-markdown-section']) node.removeAttribute(attr);
    if (!node.matches('code')) node.removeAttribute('class');
  }
  root.normalize();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (text.parentElement?.closest('code, pre')) continue;
    let value = text.textContent!.replace(/[ \t\r\n]+/g, ' ');
    if (isBlock(text.previousSibling) || (!text.previousSibling && isBlock(text.parentNode))) value = value.replace(/^ /, '');
    if (isBlock(text.nextSibling) || (!text.nextSibling && isBlock(text.parentNode))) value = value.replace(/ $/, '');
    text.textContent = value;
  }
  return root.innerHTML.trim();
}

export function compare(source: string) {
  // Parse the published spec in an inert template. Its examples represent
  // spaces with spans and tabs with arrows in both input and expected output.
  const spec = document.createElement('template');
  spec.innerHTML = source;
  const cases = spec.content.querySelectorAll('.example[id^="example-"]');
  if (cases.length !== 677) throw new Error(`Unexpected GFM example count: ${cases.length}`);
  const failures: string[] = [];
  const extensions: number[] = [];
  for (const [index, example] of cases.entries()) {
    const number = index + 1;
    if (example.id !== `example-${number}`) throw new Error(`Missing example ${number}`);
    const read = (language: string) => example.querySelector('.language-' + language)!.textContent!.replaceAll('→', '\t');
    const markdown = read('markdown');
    const expected = document.createElement('template');
    expected.innerHTML = DOMPurify.sanitize(read('html'), { ALLOW_DATA_ATTR: false, FORBID_TAGS: ['style'], FORBID_ATTR: ['style'] });
    // Report the two core examples whose expected output changes with §6.9
    // enabled. Check both the published text and the extended destination.
    const autolink = number === 620 || number === 621;
    if (autolink) extensions.push(number);
    for (const timeline of [false, true]) {
      const ref = document.createElement('div');
      ref.append(expected.content.cloneNode(true));
      const view = timeline
        ? renderEntry({ meta: { created: stamp }, content: markdown, weekFile: '2026-09-28' }, opts, document.createElement('main'))
        : renderAssetDetail('test.md', { kind: 'markdown', text: markdown }, opts, []);
      const body = view.querySelector<HTMLElement>('.rendered-content')!;
      if (autolink) {
        const link = body.querySelector('p > a:only-child');
        const href = (number === 621 ? 'mailto:' : '') + markdown.trim();
        if (link?.getAttribute('href') !== href) failures.push(`${example.id} expected autolink to ${href}`);
        else link.replaceWith(...link.childNodes);
      }
      const actual = canonical(body, timeline);
      const wanted = canonical(ref, timeline);
      if (actual !== wanted) failures.push(`${example.id} (${timeline ? 'entry' : 'document'})\n${markdown}\nExpected ${wanted}\nReceived ${actual}`);
    }
  }
  return { count: cases.length, extensions, failures };
}
