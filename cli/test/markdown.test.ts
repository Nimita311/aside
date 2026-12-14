import { describe, expect, it } from 'vitest';
import { markdownReferenceText, withoutCode } from '../src/core/markdown.js';
import { extractContentReferences } from '../src/core/content-reference.js';
import { resolveMutationRefs } from '../src/core/mutation-reference.js';
import { markdownResourceUrls } from '../src/core/resource-url.js';

describe('Markdown code masking', () => {
  const handle = 'aside:/project/2026-10-10-example';

  it.each([
    `Discussed work:\n    ${handle}`,
    `Discussed work:\n\t${handle}`,
    `> Discussed work:\n>     ${handle}`,
    `> Discussed work:\n    ${handle}`,
    `- Discussed work:\n      ${handle}`,
  ])('keeps indented paragraph continuations as prose: %s', markdown => {
    expect(withoutCode(markdown)).toBe(markdown);
  });

  it.each([
    `    ${handle}`,
    `Discussed work:\n\n    ${handle}`,
    `# Heading\n    ${handle}`,
    `- - -\n    ${handle}`,
    `- Discussed work:\n\n      ${handle}`,
    `\`\`\`\nexample\n\`\`\`\n    ${handle}`,
  ])('still masks actual indented code blocks: %s', markdown => {
    const masked = withoutCode(markdown);
    expect(masked).not.toContain(handle);
    expect(masked.length).toBe(markdown.length);
    expect(masked.split('\n').length).toBe(markdown.split('\n').length);
  });

  it.each([
    `First unmatched \`\n\n${handle}\n\nLater unmatched \``,
    `First unmatched \`\n \t\n${handle}\n\nLater unmatched \``,
    `> First unmatched \`\n>\n> ${handle}\n>\n> Later unmatched \``,
    `First unmatched \`\n# ${handle} \``,
    `- First unmatched \`\n- ${handle} \``,
  ])('never pairs inline delimiters across Markdown blocks: %s', markdown => {
    expect(withoutCode(markdown)).toBe(markdown);
  });

  it.each([
    `Read \`\n${handle}\n\` as a literal.`,
    `> Read \`\n> ${handle}\n> \` as a literal.`,
    `> Read \`\n${handle}\n\` as a literal.`,
    `- Read \`\n  ${handle}\n  \` as a literal.`,
  ])('masks multiline inline code within a paragraph: %s', markdown => {
    const masked = withoutCode(markdown);
    expect(masked).not.toContain(handle);
    expect(masked.length).toBe(markdown.length);
    expect(masked.split('\n').length).toBe(markdown.split('\n').length);
  });
});

describe('Markdown reference destinations', () => {
  const base = 'notes/2026/2026-07-13.md';
  const artifact = '2026-07-17-report';
  const attachment = `artifacts/2026/${artifact}/view.html`;
  const relative = `../../${attachment}`;
  const handle = `aside:/artifact/${artifact}`;

  it('recognizes bare URLs in compact GFM cells and keeps pipes outside tables in URLs', () => {
    const marker = 'aside:/ref/report';
    const table = `|Target|Another|\n|:---|---:|\n|${marker}|${marker}#details|`;
    const prose = 'Read aside:/asset/a|b';
    const refs = new Map([['report', {url: handle}]]);
    const expected = table.replaceAll(marker, handle) + '\n\n' + prose;
    expect(resolveMutationRefs(table + '\n\n' + prose, refs)).toEqual({markdown: expected, errors: []});
    expect(markdownResourceUrls(expected).map(url => url.target)).toEqual([
      {kind: 'artifact', id: artifact}, {kind: 'artifact', id: artifact}, {kind: 'asset', path: 'a|b'},
    ]);
    expect(markdownResourceUrls('Header A|Header B\n---|---\n' + handle + '|' + handle)).toHaveLength(2);
    expect(markdownResourceUrls('A|B\n---|---\n<img src="https://example.org/a.png">|' + handle + '\n---\n' + prose)
      .map(url => url.target)).toEqual([{kind: 'artifact', id: artifact}, {kind: 'asset', path: 'a|b'}]);
  });

  it('retains reference-definition titles on following lines, including multiline and quoted titles', () => {
    const marker = 'aside:/ref/report';
    const markdown = [
      `[a]: ${marker}`, '  "title aside:/ref/missing"', '',
      `[b]: ${marker}`, "  'two lines", "  aside:/ref/missing'", '',
      `> [c]: ${marker} (multiline`, '> title aside:/ref/missing)', '',
      `[d]: ${marker}`, '', '"Paragraph: aside:/ref/report"', '',
      '[a] [b] [c] [d]',
    ].join('\n');
    expect(resolveMutationRefs(markdown, new Map([['report', {url: handle}]]))).toEqual({
      markdown: markdown.replaceAll(marker, handle), errors: [],
    });
  });

  it('keeps a leading triple-backtick span literal while resolving subsequent prose', () => {
    const span = '```aside:/ref/example```';
    const result = resolveMutationRefs(span + ' then aside:/ref/report', new Map([['report', {url: handle}]]));
    expect(result).toEqual({markdown: span + ' then ' + handle, errors: []});
  });

  it('resolves used reference-style links and images, with first definition winning', () => {
    const text = [
      '[Open][RePORT view] ![Diagram][] [Report   View]',
      '',
      `[Report View]: <${relative}> "Title"`,
      `[diagram]:`,
      `    ../../artifacts/2026/${artifact}/figure%20one.png`,
      '[report view]: ../../projects/2026/unused.md',
      `[unused]: ${handle}/unused.txt`,
    ].join('\n');
    expect(extractContentReferences(text, base)).toEqual([
      {kind: 'artifact', id: artifact, filename: 'view.html', filePath: attachment},
      {kind: 'artifact', id: artifact, filename: 'figure one.png', filePath: `artifacts/2026/${artifact}/figure one.png`},
      {kind: 'artifact', id: artifact, filename: 'view.html', filePath: attachment},
    ]);
    expect(markdownReferenceText(text).prose).not.toContain('unused');
  });

  it('reads rendered HTML destinations and masks code, comments, labels, and external URLs', () => {
    const text = [
      `<a href='${relative}' title="A > B">Open</a>`,
      `<IMG SRC=../../artifacts/2026/${artifact}/figure.png>`,
      `<iframe src="../../artifacts/2026/${artifact}/another&#46;html">${handle}/fallback.html</iframe>`,
      `<a title="${handle}/title.txt" href="https://outside.test/${handle}">${handle}/label.txt</a>`,
      `<!-- <img src="${relative}"> -->`,
      `<code><img src="${relative}"></code>`,
      `<p title="${handle}/title.txt">Plain prose</p>`,
      `<img src="&#35;artifact/${artifact}/escaped.png">`,
      `\\<img src="${relative}">`,
      '```html', `<iframe src="${relative}"></iframe>`, '```',
    ].join('\n');
    expect(extractContentReferences(text, base)).toEqual([
      {kind: 'artifact', id: artifact, filename: 'view.html', filePath: attachment},
      {kind: 'artifact', id: artifact, filename: 'figure.png', filePath: `artifacts/2026/${artifact}/figure.png`},
      {kind: 'artifact', id: artifact, filename: 'another.html', filePath: `artifacts/2026/${artifact}/another.html`},
    ]);
  });

  it('scans the local media attributes resolved by the renderer', () => {
    const directory = `artifacts/2026/${artifact}`;
    const text = [
      `<video src="../../${directory}/talk.mp4" poster="../../${directory}/cover.png">`,
      `<source src="../../${directory}/talk.webm"><track src="../../${directory}/captions.vtt"></video>`,
      `<audio src="../../${directory}/audio.mp3"></audio>`,
      `<video poster="../../${directory}/poster-only.png"></video>`,
    ].join('\n');
    expect(extractContentReferences(text, base)).toEqual(
      ['talk.mp4', 'cover.png', 'talk.webm', 'captions.vtt', 'audio.mp3', 'poster-only.png']
        .map(filename => ({kind: 'artifact', id: artifact, filename, filePath: `${directory}/${filename}`})),
    );
  });

  it('uses rendered Markdown destinations for escaped punctuation, entities, and nested image labels', () => {
    const directory = `artifacts/2026/${artifact}`;
    const text = [
      String.raw`[Open](../../${directory}/report\(draft\).pdf)`,
      `![Image [draft]](../../${directory}/image&#46;png)`,
      `[![Preview](../../${directory}/preview.png)](../../${directory}/full.pdf)`,
      `[Named][report] [Literal](\\${handle}/literal.txt) [Encoded](&#35;artifact/${artifact}/literal.txt)`,
      '',
      `[report]: ../../${directory}/reference&#x2e;pdf`,
    ].join('\n');
    expect(extractContentReferences(text, base)).toEqual(
      ['report(draft).pdf', 'image.png', 'preview.png', 'full.pdf', 'reference.pdf']
        .map(filename => ({kind: 'artifact', id: artifact, filename, filePath: `${directory}/${filename}`})),
    );
  });

  it('ignores unused, escaped, and unresolved reference syntax', () => {
    const text = [
      `[Unresolved][missing] \\[escaped] [Label ${handle}][external]`,
      '',
      `[escaped]: ${relative}`,
      `[external]: https://outside.test/${handle}`,
      `[unused]: ${handle}/unused.txt`,
      '',
      'Example of a definition inside a paragraph',
      `[not-a-definition]: ${relative}`,
      '',
      '[not-a-definition]',
    ].join('\n');
    expect(extractContentReferences(text, base)).toEqual([]);
  });

  it('keeps real links after literal comment openers', () => {
    const text = [
      'A literal comment opener: `<!--`.',
      '',
      '~~~html', '<!--', '~~~',
      '',
      '\\<!-- also literal',
      '',
      `<iframe src="${relative}"></iframe>`,
    ].join('\n');
    expect(extractContentReferences(text, base)).toEqual([
      {kind: 'artifact', id: artifact, filename: 'view.html', filePath: attachment},
    ]);
  });

  it('joins soft-broken labels and ignores definitions inside discarded HTML', () => {
    const text = [
      '<!--', '```html', '-->',
      '',
      '[Open][Report', 'View] [ignored]',
      '',
      `[report view]: ${relative}`,
      '',
      '<script>', '', `[ignored]: ${handle}/hidden.txt`, '</script>',
    ].join('\n');
    expect(extractContentReferences(text, base)).toEqual([
      {kind: 'artifact', id: artifact, filename: 'view.html', filePath: attachment},
    ]);
  });

  it('moves past malformed destinations without consuming later links', () => {
    const text = '[x]('.repeat(512) + '\n' + '[y](<'.repeat(512) + `\n\n[Open](${relative})`;
    expect(extractContentReferences(text, base)).toEqual([
      {kind: 'artifact', id: artifact, filename: 'view.html', filePath: attachment},
    ]);
  });
});
