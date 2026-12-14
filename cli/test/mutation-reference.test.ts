import { describe, expect, it } from 'vitest';
import { isMutationRefName, resolveMutationRefs, type MutationRefTarget } from '../src/core/mutation-reference.js';

const report = 'aside:/artifact/2026-10-05-report';
const project = 'aside:/project/2026-10-05-launch';
const refs = new Map<string, MutationRefTarget>([
  ['report', { url: report, attachments: new Set(['chart one.png', 'preview.png', 'page.html']) }],
  ['pr', { url: project }],
]);

describe('mutation-local Markdown references', () => {
  it('rewrites bare, labeled, reference-style, image, autolink, and HTML destinations in place', () => {
    const source = [
      'See **aside:/ref/pr**, then <aside:/ref/report#details>.',
      '[aside:/ref/label](aside:/ref/pr "aside:/ref/title") and ![chart](<aside:/ref/report/chart%20one.png>).',
      '[![preview](aside:/ref/report/preview.png)](aside:/ref/report)',
      '<iframe src="aside:/ref/report/page.html?x=1&amp;y=2">aside:/ref/fallback</iframe>',
      'Read [the report][r].',
      '',
      '[r]: <aside:/ref/report> "aside:/ref/title"',
    ].join('\n');
    expect(resolveMutationRefs(source, refs)).toEqual({
      errors: [], markdown: [
        `See **${project}**, then <${report}#details>.`,
        `[aside:/ref/label](${project} "aside:/ref/title") and ![chart](<${report}/chart%20one.png>).`,
        `[![preview](${report}/preview.png)](${report})`,
        `<iframe src="${report}/page.html?x=1&amp;y=2">aside:/ref/fallback</iframe>`,
        'Read [the report][r].',
        '',
        `[r]: <${report}> "aside:/ref/title"`,
      ].join('\n'),
    });
  });

  it('preserves query and fragment source across different destination escaping rules', () => {
    const source = [
      '<a href="aside:/ref/r&#101;port/page.html&quest;name=&copy;&amp;other=%26#here">Page</a>',
      '[project](aside:/ref/pr?names=a&amp;names=b%20c#heading)',
      '[escaped delimiter](aside:/ref/pr\\#section)',
      '[escaped entity delimiter](aside:/ref/pr\\&quest\\;a=1&amp;b=2)',
      '<aside:/ref/pr?names=a&amp;names=b#heading>',
      'aside:/ref/report/page.html?query=one&query=two',
    ].join('\n');
    expect(resolveMutationRefs(source, refs)).toEqual({errors: [], markdown: source
      .replace('aside:/ref/r&#101;port', report)
      .replaceAll('aside:/ref/pr', project)
      .replace('aside:/ref/report', report)});
  });

  it('checks the decoded attachment filename on the labeled artifact', () => {
    const source = 'aside:/ref/report/Chart%20one.png';
    expect(resolveMutationRefs(source, refs)).toEqual({ markdown: source, errors: [
      'Unknown attachment "Chart one.png" on ref "report" in "aside:/ref/report/Chart%20one.png".',
    ] });
    expect(resolveMutationRefs(source, new Map([['report', {url: report}]])).errors).toHaveLength(1);
  });

  it('resolves regions on labeled records and distinguishes an attachment named region', () => {
    const source = '![Status](aside:/ref/pr/region/进度)\n\naside:/ref/report/region/details\n\naside:/ref/report/region';
    const labeled = new Map(refs);
    labeled.set('pr', {url: project, regions: new Set(['进度'])});
    labeled.set('report', {url: report, attachments: new Set(['region']), regions: new Set(['details'])});
    expect(resolveMutationRefs(source, labeled)).toEqual({errors: [], markdown:
      `![Status](${project}/region/${encodeURIComponent('进度')})\n\n${report}/region/details\n\n${report}/region`});
    const missing = 'aside:/ref/pr/region/missing';
    expect(resolveMutationRefs(missing, labeled)).toEqual({markdown: missing, errors: [
      'Unknown region "missing" on ref "pr" in "aside:/ref/pr/region/missing".',
    ]});
  });

  it('resolves the first visible line after record trimming while preserving surrounding whitespace and code', () => {
    const labeled = new Map([['pr', {url: project, regions: new Set(['status'])}]]);
    const source = '\n    ![Ready](aside:/ref/pr/region/status)\n\n    aside:/ref/literal\n';
    expect(resolveMutationRefs(source, labeled)).toEqual({markdown: source.replace('aside:/ref/pr', project), errors: []});
    expect(resolveMutationRefs(source.replace('status', 'missing'), labeled).errors).toEqual([
      expect.stringContaining('Unknown region "missing"'),
    ]);
  });

  it('keeps literals, external URLs, and ordinary Aside URLs untouched', () => {
    const source = [
      'Use `aside:/ref/pr` or <code>aside:/ref/pr</code>. <!-- aside:/ref/pr -->',
      '[elsewhere](https://example.test/aside:/ref/nope) https://example.test/?to=aside:/ref/nope',
      'aside://work/ref/pr aside:/project/ref aside:/reference/pr aside:/Ref/pr',
      '```md', '![literal](aside:/ref/report/a.png)', '```',
    ].join('\n');
    expect(resolveMutationRefs(source, refs)).toEqual({ markdown: source, errors: [] });
  });

  it('resolves case-sensitive labels including self only when declared', () => {
    expect(isMutationRefName('Report_2-a')).toBe(true);
    expect(isMutationRefName('my report')).toBe(false);
    expect(resolveMutationRefs('aside:/ref/self', new Map([['self', {url: project}]])).markdown).toBe(project);
    const source = 'aside:/ref/PR and aside:/ref/self/chart.png and aside:/ref/pr.';
    const {markdown, errors} = resolveMutationRefs(source, refs);
    expect(markdown).toBe(source);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toBe('Unknown ref "PR" in "aside:/ref/PR".');
    expect(errors[1]).toContain('Unknown ref "self" in "aside:/ref/self/chart.png"');
  });

  it.each([
    'aside:/ref', 'aside:/ref/', 'aside:/ref#summary', 'aside:/ref//file', 'aside:/ref/report/',
    'aside:/ref/report/folder/file', 'aside:/ref/pr/chart.png', 'aside:/ref/report/bad%2Ffile',
    'aside:/ref/pr/region/', 'aside:/ref/pr/region/a%2Fb', 'aside:/ref/pr/region/one/two', 'aside:/ref/pr/automation/a',
    'aside:/ref/report/%2E%2E', 'aside:/ref/report/%zz', 'aside:/ref/report/' + 'a'.repeat(256),
    'aside:/ref/pr#' + String.fromCharCode(0xd800),
  ])('rejects invalid syntax or attachment targets in %s', value => {
    expect(resolveMutationRefs(`[link](${value})`, refs).errors).toHaveLength(1);
  });
});
