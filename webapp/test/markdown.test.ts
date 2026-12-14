// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderDiagrams } from '../src/diagrams';
import { renderAssetDetail, renderEntry, type RenderOptions } from '../src/render';

const stamp = '2026-10-04T09:00';
const opts: RenderOptions = {
  now: stamp, nowDate: new Date(stamp), timeFormat: '24h',
  expandProjects: false, expandActions: false, activeFilter: null,
  resolveName: (_type, id) => id, refMarks: () => [], routeHref: route => '/work/' + route,
  onTagClick: vi.fn(), onAssetClick: vi.fn(), onEntryTimeClick: vi.fn(),
};
afterEach(() => { document.body.replaceChildren(); vi.clearAllMocks(); vi.restoreAllMocks(); });

describe.each(['timeline', 'document'])('%s Markdown', view => {
  function render(content: string) {
    // Happy DOM drops the first outer element during DOMPurify import.
    content = 'Intro.\n\n' + content;
    const root = view === 'timeline'
      ? renderEntry({ meta: { created: stamp }, weekFile: '2026-09-28', content }, opts, document.createElement('main'))
      : renderAssetDetail('assets/test.md', { kind: 'markdown', text: content }, opts, []);
    document.body.append(root);
    return root.querySelector<HTMLElement>('.rendered-content')!;
  }

  it('renders alerts with their Markdown and preserves ordinary quotations', () => {
    const kinds = ['Note', 'Tip', 'Important', 'Warning', 'Caution'];
    const root = render(kinds.map(kind => `> [!${kind.toUpperCase()}]\n> **First**\n>\n> [Local](guide.md)`).join('\n\n')
      + '\n\n> [!ASIDE]\n> Text\n\n> [!NOTE] ordinary\n\n> `[!TIP]`');
    expect([...root.querySelectorAll('.alert-title')].map(n => n.textContent)).toEqual(kinds);
    expect(root.querySelectorAll('.markdown-alert strong')).toHaveLength(5);
    expect(root.querySelectorAll('.markdown-alert .asset-link')).toHaveLength(5);
    expect(root.querySelectorAll('.markdown-alert br')).toHaveLength(0);
    expect(root.querySelectorAll('blockquote')).toHaveLength(3);
    expect(root.querySelector('blockquote')?.textContent).toContain('[!ASIDE]');
  });

  it('numbers notes by use, with one return link per reference and unique destinations', () => {
    const text = 'See[^b] then[^a] again[^b] and `[^b]` or [^missing].\n\n[^a]: **Second**\n\n  [^b]: single';
    const root = render(text);
    const copy = render(text);
    const refs = [...root.querySelectorAll<HTMLAnchorElement>('sup > a')];
    expect(refs.map(a => a.textContent)).toEqual(['1', '2', '1']);
    expect(root.querySelector('.asset-link')).toBeNull();
    expect(root.querySelector('.footnotes li')?.textContent).toContain('single');
    expect(root.querySelector('.footnotes strong')?.textContent).toBe('Second');
    expect(root.querySelector('code')?.textContent).toBe('[^b]');
    expect(root.textContent).toContain('[^missing]');
    expect(copy.querySelector('sup a')?.id).not.toBe(refs[0].id);
    expect([...root.querySelectorAll<HTMLAnchorElement>('.footnotes a')].map(a => a.hash))
      .toEqual([refs[0], refs[2], refs[1]].map(a => '#' + a.id));
    refs[0].click();
    expect(document.activeElement).toBe(root.querySelector('.footnotes li'));
  });

  it('scopes Unicode slugs, permalinks and section jumps to one Markdown body', () => {
    const text = '[Go](#%C3%A9t%C3%A9-1) [Other](guide.md#setup) [Project](aside:/project/2026-10-04-example)\n\n## Été!\n\n## **Été**';
    render(text);
    const root = render(text);
    const headings = root.querySelectorAll('h2');
    expect(root.querySelectorAll('.heading-link')).toHaveLength(2);
    expect(root.querySelector('.inline-tag-project')).toBeTruthy();
    const jump = root.querySelector('a')!;
    expect(jump.hash).toBe('#%C3%A9t%C3%A9-1');
    jump.click();
    expect(document.activeElement).toBe(headings[1]);
    const asset = root.querySelector<HTMLAnchorElement>('.asset-link')!;
    expect(asset.hash).toBe('#setup');
    asset.click();
    expect(opts.onAssetClick).toHaveBeenCalledWith(view === 'timeline' ? 'notes/2026/guide.md' : 'assets/guide.md', '#setup');
  });

  it('keeps escapes out of slugs and preserves the timeline soft-break policy', () => {
    const root = render('## Setup &#35;1\n\na\nb  \nc');
    expect(root.querySelector<HTMLAnchorElement>('.heading-link')?.hash).toBe('#setup-1');
    expect(root.querySelectorAll('br')).toHaveLength(view === 'timeline' ? 2 : 1);
  });

  it('highlights a known language without changing text or interpreting code as HTML', async () => {
    const source = 'const text = "<img src=x> aside:/project/2026-10-04-example";';
    const root = render(['js', 'made-up', ''].map(lang => `~~~${lang}\n${source}\n~~~`).join('\n\n'));
    await renderDiagrams(root);
    const blocks = [...root.querySelectorAll('pre code')];
    expect(blocks.map(code => code.textContent)).toEqual(Array(3).fill(source + '\n'));
    expect(root.querySelectorAll('.hljs-keyword')).toHaveLength(1);
    expect(root.querySelector('pre img, pre a')).toBeNull();
  });

  it('typesets inline and block math, leaving prices, escapes, code and invalid math readable', async () => {
    Object.defineProperty(document, 'compatMode', { configurable: true, value: 'CSS1Compat' });
    const root = render('Pay $5 or $10. $x^2$ and `$y$` and \\$z$\n\n$$\n\\frac{1}{2}\n$$\n\n~~~math\na+b\n~~~\n\n$\\invalid{}$');
    await renderDiagrams(root);
    expect(root.querySelector('.inline-math math')).toBeTruthy();
    expect(root.querySelectorAll('.display-math math')).toHaveLength(2);
    expect(root.textContent).toContain('Pay $5 or $10.');
    expect(root.textContent).toContain('$y$ and $z$');
    expect(root.querySelector('code.inline-math')?.textContent).toBe('\\invalid{}');
  });

  it('expands GitHub aliases in prose and link labels while preserving literal source', () => {
    const root = render(':+1: :thumbsup: :sparkles: :unknown: \\:wave: `:wave:` [:wave:](https://example.org/:wave:)\n\n~~~text\n:wave:\n~~~');
    expect(root.textContent).toContain('👍 👍 ✨ :unknown: :wave: :wave: 👋');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.org/:wave:');
    expect(root.querySelector('pre')?.textContent).toContain(':wave:');
  });

  it('keeps disabled task controls and ordinary siblings separate in nested lists', () => {
    const root = render('- [x] Done\n  - [ ] Next\n  - Ordinary\n- Plain');
    const checks = [...root.querySelectorAll<HTMLInputElement>('li input[type=checkbox]')];
    expect(checks.map(box => [box.disabled, box.checked])).toEqual([[true, true], [true, false]]);
    expect(root.querySelectorAll('li')).toHaveLength(4);
  });

  it('matches GFM examples 521, 549 and 634', () => {
    const xmpp = ['txt', 'txt@bin', 'txt@bin.com'].map(resource => 'xmpp:foo@bar.baz/' + resource);
    const root = render('[link [foo [bar]]](/uri)\n\n[ẞ]\n\n[SS]: /url\n\n' + xmpp.join('\n'));
    expect([...root.querySelectorAll('a')].map(a => [a.textContent, a.getAttribute('href')]))
      .toEqual([['link [foo [bar]]', '/uri'], ['ẞ', '/url'], ...xmpp.map(link => [link, link])]);
  });

  it('reserves the alert marker before parsing rules and reference definitions', () => {
    const root = render('> [!NOTE]\n> ---\n> Body\n\n> [!TIP]\n> Next\n\n[!TIP]: guide.md');
    expect(root.querySelectorAll('.markdown-alert')).toHaveLength(2);
    expect(root.querySelector('.markdown-alert hr')).toBeTruthy();
    expect(root.querySelector('.asset-link, h2')).toBeNull();
    expect(root.textContent).not.toContain('[!');
  });

  it('keeps footnotes, formulas and emoji literal inside HTML code', () => {
    const root = render('Literal <code>[^a] $x$ :wave:</code> and note[^a].\n\n[^a]: single');
    expect(root.querySelector('code')?.textContent).toBe('[^a] $x$ :wave:');
    expect(root.querySelector('code code, code a')).toBeNull();
    expect(root.querySelectorAll('sup > a')).toHaveLength(1);
  });

  it('does not recursively interpret a definition body as more definitions', () => {
    const root = render('See[^a]\n\n' + '[^a]: '.repeat(2000) + 'end');
    expect(root.querySelectorAll('.footnotes li')).toHaveLength(1);
    expect(root.querySelector('.footnotes')?.textContent).toContain('end');
  });

  it('opens a disclosure before following an authored heading ID', () => {
    const root = render('[Go](#old-name)\n\n<details><summary>More</summary><h2 id="old-name">New title</h2></details>');
    root.querySelector('a')!.click();
    expect(root.querySelector('details')?.open).toBe(true);
    expect(document.activeElement).toBe(root.querySelector('h2'));
  });
});
