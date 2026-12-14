import { describe, expect, it } from 'vitest';
import { extractArtifactReferences, parseArtifactHandle } from '../src/core/artifact-reference.js';
import { extractContentReferences, parseContentHandle } from '../src/core/content-reference.js';
import { entryMentions } from '../src/core/record-reference.js';
import {
  formatResourcePath, formatResourceUrl, markdownResourceUrls, parseResourcePath, parseResourceUrl, resourceHash, type ResourceTarget,
} from '../src/core/resource-url.js';

describe('Aside resource URLs', () => {
  it.each(['.', '..', '~.', '~..', 'daily/notes', '周報 #1 %'])('round-trips the exact job name %j through browser paths and prose', name => {
    const target: ResourceTarget = {kind: 'automation', projectId: '2026-10-01-notes', name};
    const path = new URL(formatResourcePath(target), 'https://example.invalid').pathname;
    expect(parseResourcePath(path)).toEqual(target);
    const url = formatResourceUrl({target});
    expect(markdownResourceUrls(`Open ${url}.`)).toEqual([{target}]);
  });

  it('keeps authority, resource identity, view and heading independent', () => {
    const value = {
      instance: 'work', target: {kind: 'artifact', id: '2026-10-01-guide', filename: 'article #1.md'} as const,
      query: new URLSearchParams({view: 'reader'}), fragment: 'Useful examples',
    };
    const formatted = 'aside://work/artifact/2026-10-01-guide/article%20%231.md?view=reader#Useful%20examples';
    expect(formatResourceUrl(value)).toBe(formatted);
    expect(parseResourceUrl(formatted)).toEqual(value);
    expect(parseResourceUrl('aside://work~0123456789abcdef/')).toBeUndefined();
    expect(parseResourceUrl('aside:/asset/folder/%2e%2e/elsewhere')).toBeUndefined();
  });

  it.each(['project/notes', 'entry/2026-10-01T08:00', 'action/ship', 'action/ship/occurrence/2026-10-01',
    'artifact/2026-10-01-guide'])('addresses a named Markdown region on %s', owner => {
    const value = `aside://work/${owner}/region/状态_2?search=release#next`;
    const ref = parseResourceUrl(value)!;
    expect(ref).toEqual({instance: 'work', target: parseResourcePath('/' + owner), region: '状态_2',
      query: new URLSearchParams({search: 'release'}), fragment: 'next'});
    expect(formatResourceUrl(ref)).toBe(value.replace('状态', encodeURIComponent('状态')));
    expect(resourceHash(ref)).toBe(`#region/${encodeURIComponent('状态_2')}`);
  });

  it('keeps regions distinct from assets, attachment paths and heading fragments', () => {
    const file = {kind: 'artifact', id: '2026-10-01-guide', filename: 'region'} as const;
    expect(parseResourceUrl('aside:/artifact/2026-10-01-guide/region')).toEqual({target: file});
    expect(parseResourceUrl('aside:/asset/files/region/notes')).toEqual({target: {kind: 'asset', path: 'files/region/notes'}});
    expect(resourceHash(parseResourceUrl('aside:/project/p#region/notes')!)).toBe('#region%2Fnotes');
    for (const path of ['project/p/region/', 'project/p/region/..', 'project/p/region/a%2Fb', 'project/p/region/a%20b',
      'project/p/region/a/b', 'project/p/automation/review/region/status', 'artifact/doc/attachment/region/status',
      'action/a/delegation/region/status', 'region/status']) expect(parseResourceUrl('aside:/' + path)).toBeUndefined();
    expect(() => formatResourceUrl({target: file, region: 'status'})).toThrow(/region/);
    expect(() => formatResourceUrl({target: {kind: 'project', id: 'p'}, region: 'a/b'})).toThrow(/region/);
  });

  it('counts links and embeds toward the source records without treating regions as file handles', () => {
    const artifact = 'aside:/artifact/2026-10-01-guide/region/intro';
    const body = ['[Notes](aside:/project/notes/region/status)', '![Progress](aside://work/action/a/region/status)',
      `![Intro](${artifact})`, 'aside://elsewhere/project/remote/region/status'].join('\n\n');
    expect(entryMentions(body, 'work')).toEqual({projects: new Set(['notes']), actions: new Set(['a'])});
    expect(extractContentReferences(body, 'aside.md', [], undefined, {localAuthority: 'work'})).toEqual([
      {kind: 'project', id: 'notes'}, {kind: 'action', id: 'a'}, {kind: 'artifact', id: '2026-10-01-guide'},
    ]);
    expect(extractArtifactReferences(body)).toEqual([{id: '2026-10-01-guide'}]);
    expect(parseArtifactHandle(artifact)).toBeUndefined();
    expect(parseContentHandle(artifact)).toBeUndefined();
  });

  it('preserves canonical view and fragment punctuation in bare prose', () => {
    const target = {kind: 'project', id: 'notes'} as const;
    const query = new URLSearchParams({search: 'x.'});
    expect(formatResourceUrl({target, query})).toBe('aside:/project/notes?search=x%2E');
    expect(markdownResourceUrls(`See ${formatResourceUrl({target, query})}.`)).toEqual([{target, query}]);
    const value = {target, query: new URLSearchParams({search: 'x*.'}), fragment: 'see (section).!'};
    expect(markdownResourceUrls(`See ${formatResourceUrl(value)}.`)).toEqual([value]);
  });

  it('extracts Markdown destinations and visible URL mentions without entering code or other schemes', () => {
    const draft = [
      '**aside:/project/notes**—today.',
      '__aside:/action/update__',
      '<aside://work/>',
      '[Open](aside:/automation/daily%2Fnotes)',
      '`aside:/project/private`',
      '**https://example.invalid/?changelog=(aside:/project/private)**',
    ].join('\n');
    expect(markdownResourceUrls(draft).map(url => formatResourceUrl(url))).toEqual([
      'aside://work/', 'aside:/automation/daily%2Fnotes', 'aside:/project/notes', 'aside:/action/update',
    ]);
    expect(markdownResourceUrls('See aside:/.').map(url => formatResourceUrl(url))).toEqual(['aside:/']);
  });
});
