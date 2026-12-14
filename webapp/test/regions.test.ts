// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { renderAssetDetail, renderEntry, type RenderOptions } from '../src/render';
import { sectionTarget } from '../src/markdown';
import { regionSource, regionTargets } from '../src/regions';
import { resourceRoute } from '../src/resource-navigation';
import { parseResourceUrl } from '../../cli/src/core/resource-url';
import type { StoreView } from '../../cli/src/core/data-snapshot';

const stamp = '2026-10-04T09:00';
const id = '2026-10-04-launch';
const url = `aside:/project/${id}/region/status`;
const embed = `![Status](${url})`;
const block = (body: string) => `<div data-region="status">\n\n${body}\n\n</div>`;

function render(text: string, source?: string) {
  const opts: RenderOptions = {
    now: stamp, nowDate: new Date(stamp), timeFormat: '24h',
    expandProjects: false, expandActions: false, activeFilter: null,
    resolveName: () => 'Launch', refMarks: () => [], routeHref: route => '/work/' + route,
    onTagClick: vi.fn(), onAssetClick: vi.fn(), onEntryTimeClick: vi.fn(), onResourceClick: vi.fn(),
    assetFileUrl: path => '/files/' + path,
    resolveRegionSource: vi.fn(() => source === undefined ? undefined : {markdown: source, file: `projects/2026/${id}.md`}),
    sameResourceInstance: instance => instance === 'work',
  };
  // Happy DOM drops the first outer element during DOMPurify import.
  const root = renderEntry({ meta: {created: stamp}, weekFile: '2026-09-28', content: 'Intro.\n\n' + text }, opts, document.createElement('main'));
  return { root, opts };
}

describe('Markdown regions', () => {
  it('opens labeled and bare references at the owner and keeps heading navigation separate', () => {
    const {root, opts} = render(`[Release](${url})\n\n${url}\n\n## Status\n\n${block('Done')}`);
    const links = [...root.querySelectorAll<HTMLAnchorElement>('a[data-aside-url]')];
    expect(links.map(link => link.querySelector('.tag-text')?.textContent)).toEqual(['Release', 'status']);
    for (const link of links) {
      expect(link.getAttribute('href')).toBe(`/work/project/${id}/detail#region/status`);
      link.click();
      expect(opts.onResourceClick).toHaveBeenCalledWith(parseResourceUrl(url));
    }
    expect(opts.onTagClick).not.toHaveBeenCalled();
    expect(sectionTarget(root, '#region/status')?.textContent?.trim()).toBe('Done');
    expect(sectionTarget(root, '#status')?.tagName).toBe('H2');
    expect(resourceRoute(parseResourceUrl(`aside:/entry/${stamp}/region/计划`)!)).toBe(`entry/${stamp}#region/%E8%AE%A1%E5%88%92`);
    expect(resourceRoute(parseResourceUrl(`aside:/artifact/${id}/region/status`)!)).toBe(`artifact/${id}#region/status`);
  });

  it('uses source paths, reference definitions and local footnotes for each copy', () => {
    const body = 'First.\n\nRead [more][doc] and [source](#other).[^n]\n\n![Photo](photo.png)\n\n## Other';
    const {root, opts} = render(`${embed}\n\n${embed}\n\n## Other\n\n[doc]: wrong.md`,
      `## Other\n\n${block(body)}\n\n[doc]: read.md\n\n[^n]: From source\n\nPrivate tail`);
    const groups = [...root.querySelectorAll('[data-region-embed]')];
    expect(groups).toHaveLength(2);
    expect(regionTargets(root)).toEqual(Array(2).fill({kind: 'project', id}));
    expect(root.textContent).not.toContain('Private tail');
    for (const group of groups) {
      expect(group.querySelector('img')?.getAttribute('src')).toBe('/files/projects/2026/photo.png');
      group.querySelector<HTMLAnchorElement>('.asset-link')!.click();
      expect(opts.onAssetClick).toHaveBeenCalledWith('projects/2026/read.md');
      expect(group.querySelector('a[href$="#other"]')?.getAttribute('href')).toBe(`/work/project/${id}/detail#other`);
      expect(group.querySelector('a.heading-link')?.getAttribute('href')).toBe(`/work/project/${id}/detail#region/status`);
      expect(group.querySelector('.footnotes')?.textContent).toContain('From source');
    }
    expect(groups[0].querySelector('sup a')?.id).not.toBe(groups[1].querySelector('sup a')?.id);
    expect(sectionTarget(root, '#other')?.closest('[data-region-embed]')).toBeNull();
  });

  it('keeps leading code separate from imported footnotes', () => {
    const {root} = render(embed, block('    Just code\n\nSee note.[^n]') + '\n\n[^n]: A footnote');
    const group = root.querySelector('[data-region-embed]')!;
    expect(group.querySelector('code')?.textContent?.trim()).toBe('Just code');
    expect(group.querySelector('.footnotes')?.textContent).toContain('A footnote');
    expect(group.querySelector('.footnotes')?.textContent).not.toContain('Just code');
  });

  it('does not focus the wrong region when HTML repair creates a duplicate', () => {
    const {root} = render('<div data-region="status" data-region="other">Wrong</div>\n\n' + block('Correct'));
    expect(sectionTarget(root, '#region/status')).toBeUndefined();
  });

  it('keeps nested, inline and cross-instance embeds navigable without recursive or foreign reads', () => {
    const {root, opts} = render(`${embed}\n\nInline ${embed}\n\n${embed.replace('aside:/', 'aside://remote/')}\n\n\`${embed}\``, block('Body\n\n' + embed));
    expect(opts.resolveRegionSource).toHaveBeenCalledTimes(1);
    expect(root.querySelectorAll('[data-region-embed]')).toHaveLength(1);
    expect(root.querySelectorAll('a[data-aside-url]')).toHaveLength(3);
    expect(root.querySelector('code')?.textContent).toBe(embed);
    expect(root.querySelector('img')).toBeNull();
  });

  it('never substitutes an ordinary heading, a duplicate region or a region declared in an attachment', () => {
    const duplicate = block('First') + '\n\n' + block('Second');
    const {root, opts} = render(`${duplicate}\n\n${embed}\n\n![Missing](${url})`, duplicate);
    expect(sectionTarget(root, '#region/status')).toBeUndefined();
    expect(root.querySelectorAll('.region-unavailable')).toHaveLength(2);
    expect(root.querySelector('.region-unavailable')?.textContent).toContain('Status');
    expect(regionTargets(root)).toHaveLength(2);
    const file = renderAssetDetail('readme.md', {kind: 'markdown', text: 'Intro.\n\n' + block('Unrelated')}, opts, []);
    expect(sectionTarget(file, '#region/status')).toBeUndefined();
    expect(render(embed, '## Status').root.textContent).toContain('region unavailable');
  });

  it('reads all record families from the current snapshot and prefers saved occurrences', () => {
    const store = {
      getCachedEntryContents: () => new Map([[stamp, 'Entry']]),
      getCachedProject: () => ({body: 'Project'}),
      getCachedArtifact: () => ({body: 'Artifact'}),
      getActionIndex: () => [{id: '2027-01-01-saved'}],
      getCachedAction: (action: string) => action.endsWith('saved')
        ? {body: 'Saved', frontMatter: {occurrence: {template: id, original: '2027-01-01'}}}
        : {body: 'Action', frontMatter: {}},
    } as unknown as StoreView;
    expect(regionSource(store, {kind: 'entry', id: stamp})).toEqual({markdown: 'Entry', file: 'notes/2026/2026-09-28.md'});
    expect(regionSource(store, {kind: 'artifact', id})?.markdown).toBe('Artifact');
    expect(regionSource(store, {kind: 'project', id})?.markdown).toBe('Project');
    expect(regionSource(store, {kind: 'action', id})?.markdown).toBe('Action');
    expect(regionSource(store, {kind: 'occurrence', templateId: id, original: '2027-01-01'}))
      .toEqual({markdown: 'Saved', file: 'actions/2027/2027-01-01-saved.md'});
  });
});
