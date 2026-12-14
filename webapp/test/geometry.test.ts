// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderDiagrams } from '../src/diagrams';
import { renderAssetDetail, renderEntry, type RenderOptions } from '../src/render';

const stamp = '2026-10-04T09:00';
const opts: RenderOptions = {
  now: stamp, nowDate: new Date(stamp), timeFormat: '24h',
  expandProjects: false, expandActions: false, activeFilter: null,
  resolveName: (_type, id) => id, refMarks: () => [], routeHref: route => route,
  onTagClick: vi.fn(), onAssetClick: vi.fn(), onEntryTimeClick: vi.fn(),
};
const point = JSON.stringify({ type: 'Point', coordinates: [-122.4, 37.8] });
const area = JSON.stringify({ type: 'FeatureCollection', features: [{
  type: 'Feature', properties: { title: '<img src=x onerror=alert(1)> aside:/project/2026-10-04-example' },
  geometry: { type: 'Polygon', coordinates: [
    [[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]],
    [[1, 1], [1, 2], [2, 2], [2, 1], [1, 1]],
  ] },
}] });
const topology = JSON.stringify({
  type: 'Topology', transform: { scale: [0.01, 0.02], translate: [-122, 37] },
  objects: { trail: { type: 'LineString', arcs: [0, -2] } },
  arcs: [[[0, 0], [10, 0]], [[10, 10], [0, -10]]],
});
const oversized = JSON.stringify({
  type: 'Topology', objects: { trail: { type: 'LineString', arcs: Array(510).fill(0) } },
  arcs: [Array.from({ length: 101 }, (_, i) => [i % 2, 0])],
});
const stl = `solid triangle
facet normal 0 0 1
  outer loop
    vertex 0 0 0
    vertex 1.0e+1 0 0
    vertex 0 5E-1 0
  endloop
endfacet
endsolid triangle`;

afterEach(() => { document.body.replaceChildren(); });

describe.each(['timeline', 'document'])('%s geometry fences', view => {
  async function render(language: string, source: string) {
    const content = `Intro.\n\n~~~${language}\n${source}\n~~~`;
    const root = view === 'timeline'
      ? renderEntry({ meta: { created: stamp }, weekFile: '2026-09-28', content }, opts, document.createElement('main'))
      : renderAssetDetail('assets/test.md', { kind: 'markdown', text: content }, opts, []);
    document.body.append(root);
    await renderDiagrams(root);
    return root.querySelector<HTMLElement>('[data-diagram-state]')!;
  }

  it.each([
    ['GeoJSON', 'single point', point], ['GeoJSON', 'polygon with a hole', area],
    ['TopoJSON', 'transformed reversed arc', topology], ['STL', 'scientific notation', stl],
  ])('renders %s %s and preserves inert source', async (label, _, source) => {
    const host = await render(label.toLowerCase(), source);
    expect(host.dataset.diagramState).toBe('ready');
    const svg = host.querySelector('svg[role="img"]')!;
    expect(svg.getAttribute('aria-label')).toContain(label);
    if (source === point) expect(svg.querySelector('circle')?.getAttribute('cx')).toBe('300');
    if (source === area) expect(svg.querySelector('[fill-rule="evenodd"]')?.getAttribute('d')?.match(/Z/g)).toHaveLength(2);
    if (source === topology) {
      expect(svg.textContent).toContain('37.10000, -121.95000');
      expect(svg.querySelector('path[fill="none"]')?.getAttribute('d')).toMatch(/^M[\d.]+,270\.00L([\d.]+),270\.00L\1,26\.00$/);
    }
    if (source === stl) {
      const before = svg.querySelector('polygon')!.getAttribute('points');
      svg.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      expect(svg.querySelector('polygon')!.getAttribute('points')).not.toBe(before);
    }
    expect(svg.outerHTML).not.toMatch(/NaN|Infinity|onerror/);
    expect(host.querySelector('img, script, a')).toBeNull();
    expect(host.querySelector('details')?.open).toBe(false);
    expect(host.querySelector('details code')?.textContent).toBe(source + '\n');
  });

  it.each([
    ['geojson', 'broken JSON', '{'], ['geojson', 'empty collection', '{"type":"FeatureCollection","features":[]}'],
    ['geojson', 'nonfinite position', '{"type":"Point","coordinates":[1e999,0]}'],
    ['geojson', 'open polygon ring', area.replace('[0,4],[0,0]', '[0,4]')],
    ['topojson', 'invalid arc', topology.replace('[0,-2]', '[0,5]')],
    ['topojson', 'object alias bypassing arc accounting', topology.replace('"trail":', '"copy":"trail","trail":')],
    ['topojson', 'nonnumeric delta', topology.replace('[10,0]', '["10",0]')],
    ['topojson', 'nonnumeric scale', topology.replace('[0.01,0.02]', '["0.01",0.02]')],
    ['topojson', 'over 50,000 expanded points', oversized],
    ['stl', 'missing vertex', stl.replace('vertex 0 0 0', '')],
    ['stl', 'nonfinite vertex', stl.replace('5E-1', '1e999')],
  ])('leaves %s source open for %s', async (language, _, source) => {
    const host = await render(language, source);
    expect(host.dataset.diagramState).toBe('error');
    expect(host.querySelector('details')?.open).toBe(true);
    expect(host.querySelector('details code')?.textContent).toBe(source + '\n');
  });
});
