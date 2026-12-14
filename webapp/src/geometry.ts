import type { GeoJSON, Position } from 'geojson';
import type { Topology } from 'topojson-specification';
import { feature } from 'topojson-client';

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number>) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  return element;
}

function drawing(label: string) {
  return svg('svg', { viewBox: '0 0 600 320', role: 'img', 'aria-label': label, class: 'geometry' });
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Invalid or empty geometry.');
}

function position(p: Position) {
  return Array.isArray(p) && p.length >= 2 && p.every(Number.isFinite);
}

// Budget expanded coordinates before the decoder copies any shared arcs.
// A short input can reference the same long arc thousands of times.
function decode(topology: Topology): GeoJSON[] {
  check(topology.type === 'Topology' && Array.isArray(topology.arcs));
  if (topology.transform) {
    const { scale, translate } = topology.transform;
    check(position(scale) && position(translate) && scale.length === 2 && translate.length === 2);
  }
  for (const arc of topology.arcs) {
    check(Array.isArray(arc) && arc.length >= 2 && arc.every(position));
    // The decoder copies every dimension on every use of a transformed arc.
    for (const p of arc) p.length = 2;
  }
  let remaining = 50_000;
  function count(indices: unknown, depth: number) {
    check(Array.isArray(indices));
    for (const index of indices) {
      if (depth) count(index, depth - 1);
      else {
        check(Number.isInteger(index));
        const arc = topology.arcs[index < 0 ? -index - 1 : index];
        check(Array.isArray(arc) && arc.length && (remaining -= arc.length) >= 0);
      }
    }
  }
  function validate(object: Topology['objects'][string]) {
    switch (object.type) {
      case 'GeometryCollection': object.geometries.forEach(validate); break;
      case 'Point': check(position(object.coordinates)); break;
      case 'MultiPoint': check(object.coordinates.every(position)); break;
      case 'LineString': count(object.arcs, 0); break;
      case 'Polygon': case 'MultiLineString': count(object.arcs, 1); break;
      case 'MultiPolygon': count(object.arcs, 2); break;
      case null: break;
      // feature() also accepts string aliases, which would bypass the arc budget.
      default: throw new Error('Unsupported topology object.');
    }
  }
  const objects = Object.values(topology.objects);
  objects.forEach(validate);
  return objects.map(object => feature(topology, object));
}

// Draw the supplied features on an offline coordinate grid. No tiles, URLs,
// styles or HTML from the input are loaded into the application.
function map(source: string, topo: boolean) {
  const data = JSON.parse(source);
  const points: Position[] = [], lines: Position[][] = [], polygons: Position[][][] = [];
  function collect(item: GeoJSON | null) {
    if (!item) return;
    switch (item.type) {
      case 'FeatureCollection': item.features.forEach(collect); break;
      case 'Feature': collect(item.geometry); break;
      case 'GeometryCollection': item.geometries.forEach(collect); break;
      case 'Point': points.push(item.coordinates); break;
      case 'MultiPoint': points.push(...item.coordinates); break;
      case 'LineString': lines.push(item.coordinates); break;
      case 'MultiLineString': lines.push(...item.coordinates); break;
      case 'Polygon': polygons.push(item.coordinates); break;
      case 'MultiPolygon': polygons.push(...item.coordinates); break;
      default: throw new Error('Unsupported geometry.');
    }
  }
  (topo ? decode(data) : [data]).forEach(collect);
  const all = [...points, ...lines.flat(), ...polygons.flat(2)];
  check(all.length && all.every(position));
  const xs = all.map(p => p[0]), ys = all.map(p => p[1]);
  const west = Math.min(...xs), east = Math.max(...xs), south = Math.min(...ys), north = Math.max(...ys);
  const lat = (north + south) / 2, lon = (west + east) / 2;
  const aspect = south >= -90 && north <= 90 ? Math.max(0.01, Math.cos(lat * Math.PI / 180)) : 1;
  const scale = 1 / (Math.max((east - west) * aspect / 540, (north - south) / 244) || 1);
  check(Number.isFinite(lat + lon + scale) && scale > 0);
  const x = (v: number) => 300 + (v - lon) * scale * aspect;
  const y = (v: number) => 148 - (v - lat) * scale;
  const path = (line: Position[]) => {
    check(line.length >= 2);
    return 'M' + line.map(p => `${x(p[0]).toFixed(2)},${y(p[1]).toFixed(2)}`).join('L');
  };
  const root = drawing(topo ? 'TopoJSON map' : 'GeoJSON map');
  for (let i = 1; i <= 5; i++) {
    root.append(svg('path', { d: `M${100 * i} 0v296 M0 ${48 * i}h600`, stroke: 'var(--color-border-subtle)' }));
  }
  const ink = 'var(--color-accent)';
  for (const polygon of polygons) {
    check(polygon.length && polygon.every(ring => ring.length >= 4 &&
      ring[0][0] === ring.at(-1)![0] && ring[0][1] === ring.at(-1)![1]));
    root.append(svg('path', { d: polygon.map(ring => path(ring) + 'Z').join(''), fill: ink,
      'fill-rule': 'evenodd', 'fill-opacity': 0.2, stroke: ink, 'stroke-width': 2 }));
  }
  for (const line of lines) root.append(svg('path', { d: path(line), stroke: ink, 'stroke-width': 3, fill: 'none' }));
  for (const p of points) root.append(svg('circle', { cx: x(p[0]), cy: y(p[1]), r: 6, fill: ink, stroke: 'var(--color-bg)', 'stroke-width': 2 }));
  const caption = svg('text', { x: 300, y: 310, 'text-anchor': 'middle', fill: 'var(--color-text-secondary)', 'font-size': 16 });
  caption.textContent = `Center  ${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  root.append(caption);
  return root;
}

type Vertex = [number, number, number];

function model(source: string) {
  const lines = source.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  check(/^solid(?:\s|$)/i.test(lines[0]) && /^endsolid(?:\s|$)/i.test(lines.at(-1)!));
  let cursor = 1;
  function vector(prefix: RegExp): Vertex {
    const line = lines[cursor++];
    check(prefix.test(line));
    const numbers = line.replace(prefix, '').split(/\s+/);
    check(numbers.length === 3 && numbers.every(n => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(n) && Number.isFinite(+n)));
    return numbers.map(Number) as Vertex;
  }
  const triangles: Vertex[][] = [];
  while (cursor < lines.length - 1) {
    vector(/^facet\s+normal\s+/i);
    check(/^outer\s+loop$/i.test(lines[cursor++]));
    triangles.push([0, 1, 2].map(() => vector(/^vertex\s+/i)));
    check(/^endloop$/i.test(lines[cursor++]) && /^endfacet$/i.test(lines[cursor++]));
  }
  const vertices = triangles.flat();
  check(vertices.length);
  const center = [0, 1, 2].map(i => {
    const values = vertices.map(v => v[i]);
    return (Math.max(...values) + Math.min(...values)) / 2;
  });
  const radius = Math.max(...vertices.map(v => Math.hypot(...v.map((n, i) => n - center[i]))));
  check(radius > 0 && Number.isFinite(radius));
  const root = drawing('STL model. Drag or use arrow keys to rotate.');
  root.setAttribute('tabindex', '0');
  let yaw = -0.6, pitch = 0.9;
  function project(v: Vertex): Vertex {
    const [x, y, z] = v.map((n, i) => (n - center[i]) / radius);
    const depth = x * Math.sin(yaw) + y * Math.cos(yaw);
    return [x * Math.cos(yaw) - y * Math.sin(yaw), depth * Math.cos(pitch) + z * Math.sin(pitch),
      z * Math.cos(pitch) - depth * Math.sin(pitch)];
  }
  function paint() {
    const faces = triangles.map(triangle => triangle.map(project));
    const depth = (face: Vertex[]) => face[0][2] + face[1][2] + face[2][2];
    root.replaceChildren(...faces.sort((a, b) => depth(a) - depth(b)).map(face => {
      const [a, b, c] = face;
      const u = b.map((n, i) => n - a[i]), v = c.map((n, i) => n - a[i]);
      const nx = u[1] * v[2] - u[2] * v[1], ny = u[2] * v[0] - u[0] * v[2], nz = u[0] * v[1] - u[1] * v[0];
      const light = Math.abs(-0.4 * nx + 0.6 * ny + 0.7 * nz) / (Math.hypot(nx, ny, nz) || 1);
      return svg('polygon', { points: face.map(([x, y]) => `${300 + 144 * x},${160 - 144 * y}`).join(' '),
        fill: `hsl(210 55% ${35 + light * 42}%)`, stroke: 'var(--color-text)', 'stroke-width': 0.5 });
    }));
  }
  root.addEventListener('keydown', event => {
    if (!['ArrowUp', 'ArrowDown', 'ArrowRight', 'ArrowLeft'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') pitch += event.key === 'ArrowUp' ? 0.2 : -0.2;
    else yaw += event.key === 'ArrowRight' ? 0.2 : -0.2;
    paint();
  });
  root.addEventListener('pointerdown', event => root.setPointerCapture(event.pointerId));
  root.addEventListener('pointermove', event => {
    if (!root.hasPointerCapture(event.pointerId)) return;
    yaw += event.movementX / 100;
    pitch += event.movementY / 100;
    paint();
  });
  paint();
  return root;
}

export function renderGeometry(kind: 'geojson' | 'topojson' | 'stl', source: string): SVGSVGElement {
  return kind === 'stl' ? model(source) : map(source, kind === 'topojson');
}
