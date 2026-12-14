import { describe, expect, it } from 'vitest';
import { parseRegions } from '../src/core/regions.js';

describe('Markdown regions', () => {
  it('preserves raw Markdown and original offsets for nested blocks in declaration order', () => {
    const nested = '<DIV DATA-REGION=内层>**ready**</DIV>';
    const body = ['    code', '', '<div title="a > b">', nested, '</div>', '', '[plan](./plan.md)  '].join('\r\n');
    const block = `<div id="title" data-region='summary-1'>\r\n\r\n${body}\r\n\r\n</div>`;
    const markdown = '📝\r\n\r\n' + block + '\r\n\r\nTail';
    expect(parseRegions(markdown)).toEqual({errors: [], regions: [
      {id: 'summary-1', kind: 'block', start: markdown.indexOf(block), end: markdown.indexOf(block) + block.length, body},
      {id: '内层', kind: 'block', start: markdown.indexOf(nested), end: markdown.indexOf(nested) + nested.length, body: '**ready**'},
    ]});
  });

  it('includes the declaring heading and ends at a peer or ancestor, independently of heading text', () => {
    const sub = '<h3 data-region="detail">Status</h3>\n\nDetails';
    const parent = '<h2 data-region="status">Status</h2>\n\nIntro\n\n' + sub + '\n\n### Other\n\nMore';
    const last = '<h2 data-region="last">Status</h2>\n\nDone';
    const markdown = '# Plan\n\n' + parent + '\n\n<h2>Status</h2>\n\n' + last + '\n';
    const result = parseRegions(markdown);
    expect(result.errors).toEqual([]);
    expect(result.regions.map(({id, body, kind}) => ({id, body, kind}))).toEqual([
      {id: 'status', body: parent, kind: 'section'},
      {id: 'detail', body: sub, kind: 'section'},
      {id: 'last', body: last, kind: 'section'},
    ]);
    for (const region of result.regions) expect(markdown.slice(region.start, region.end).trimEnd()).toBe(region.body);
  });

  it.each(['## Next', '# Next', '<H1>Next</H1>', 'Next\n----', 'Next\nchapter\n====', 'Next\r\n====', '`Next`\n----'])(
    'recognizes section boundary %j', next => {
      const body = '<h2 data-region="a">One</h2>\n\n---\n\n### Three\n\n> ## Quote\n\n##Not a heading';
      const result = parseRegions(body + '\n\n' + next + '\n\nTail');
      expect(result).toEqual({errors: [], regions: [{id: 'a', kind: 'section', start: 0, end: body.length + 2, body}]});
    });

  it('keeps nested sections within their enclosing div and preserves it in the parent', () => {
    const child = '<h2 data-region="inner">Title</h2>\n\nInside';
    const block = `<div data-region="wrapper">\n\n${child}\n\n</div>`;
    const outer = `<h2 data-region="outer">Title</h2>\n\n${block}\n\nOutside`;
    expect(parseRegions(outer).regions.map(({body}) => body)).toEqual([outer, child, child]);
  });

  it('does not mistake masked text for whitespace around headings', () => {
    const body = [
      '<h2 data-region="one">One</h2>', '', '##[link](plan.md)', '##`code`', '`x`# Title',
      'Intro', '---[link](plan.md)', '##<!-- comment -->Text', 'After',
    ].join('\n');
    expect(parseRegions(body + '\n\n## [Next](plan.md)').regions[0]?.body).toBe(body);
  });

  it('keeps sections within their enclosing HTML, quote and list item', () => {
    const details = '<h2 data-region="details">Details</h2>\n\nInfo';
    const quote = '> <h2 data-region="quote">Quote</h2>\n>\n> Inside';
    const item = '- <h2 data-region="item">Item</h2>\n\n  - One\n  - Two';
    const outer = [
      '<h2 data-region="outer">Outer</h2>', '<details>\n<summary>More</summary>', details,
      '</details>', quote + '\n> ## Next', item + '\n- Other', 'Outside',
    ].join('\n\n');
    const result = parseRegions(outer + '\n\n## End');
    expect(result.errors).toEqual([]);
    expect(result.regions.map(region => region.body)).toEqual([outer, details, quote, item]);
  });

  it('ignores code, comments, escaped markup, quoted attributes and hidden HTML', () => {
    const example = '<div data-region="example">test</div>';
    const markdown = [
      '<!--', '```html', example, '-->',
      '', '    ' + example, '', '````', '```', example, '````', '',
      '`' + example + '`', '', '\\' + example, '', '<p title=\'' + example + '\'>Ordinary text</p>',
      '<code>' + example + '</code>', '<script>' + example + '</script>', '<iframe>' + example + '</iframe>', '',
      '<textarea>' + example + '</textarea>', '<https://example.org/data-region>', '<aside:/project/data-region>',
      '[Link](https://example.org/ "<div data-region=example>Title</div>")', '',
      '<div data-region="real">', '', '~~~', '</div>', '~~~', '', '`</div>`', '', '</div>',
    ].join('\n');
    const result = parseRegions(markdown);
    expect(result.errors).toEqual([]);
    expect(result.regions.map(({id, body}) => ({id, body}))).toEqual([{id: 'real', body: '~~~\n</div>\n~~~\n\n`</div>`'}]);
  });

  it('rejects duplicate IDs across blocks and sections without hiding unrelated regions', () => {
    const result = parseRegions('<div data-region="a">First</div>\n\n<div data-region="b">Other</div>\n\n<h2 data-region="a">Second</h2>');
    expect(result.regions.map(region => region.id)).toEqual(['b']);
    expect(result.errors).toEqual([expect.stringMatching(/duplicate region ID "a"/i)]);
  });

  it.each([
    ['<div data-region="open">body', /unclosed.*open.*<\/div>/i],
    ['<h3 data-region="open">Heading</h2>', /unclosed.*open.*<\/h3>/i],
    ['<div data-region>body</div>', /invalid data-region/i],
    ['<div data-region="a\/b">body</div>', /invalid data-region/i],
    ['<div data-region="a" data-region="b">body</div>', /multiple data-region/i],
    ['<span data-region="inline">body</span>', /invalid data-region/i],
  ])('reports malformed declaration %s', (markdown, message) => {
    expect(parseRegions(markdown)).toEqual({regions: [], errors: [expect.stringMatching(message)]});
  });
});
