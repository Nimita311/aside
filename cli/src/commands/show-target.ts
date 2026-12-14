// CLI links resolve to the same validated targets as the MCP show tool.
import { artifactHandle, assertArtifactId, assertAttachmentFilename, parseArtifactHandle } from '../core/artifact-reference.js';
import { isInstanceAddress } from '../core/identity.js';
import { isWallMinute } from '../core/scheduling.js';
import { parseDateHandle } from '../core/date-reference.js';
import { formatResourceUrl, parseResourceUrl } from '../core/resource-url.js';
import { parseMarker } from '../mcp/calendar/markers.js';
import type { ShowArgs } from '../mcp/tools/show.js';

export interface ShowTarget {
  instanceId?: string;
  args: ShowArgs;
}

function entryId(id: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::[0-5]\d)?$/.test(id) && isWallMinute(id.slice(0, 16));
}

export function parseShowSource(source: string): string {
  const target = parseArtifactHandle(source);
  if (!target?.filename) throw new Error('source must name an exact attachment: aside:/artifact/<id>/<filename>.');
  assertArtifactId(target.id); assertAttachmentFilename(target.filename);
  return artifactHandle(target.id, target.filename);
}

function targetArgs(parts: string[]): ShowArgs {
  const [kind, id, ...tail] = parts;
  if (kind === 'project' || kind === 'action') {
    if (!id || !/^[\p{L}\p{N}\p{M}_-]+$/u.test(id)) throw new Error('Invalid project or action handle.');
    if (tail.length === 0 || (tail.length === 1 && tail[0] === 'detail')) return { [kind]: id, detail: true };
    if (tail.length === 1 && entryId(tail[0])) return { [kind]: id, entry: tail[0] };
  }
  if (kind === 'entry' && id && entryId(id) && tail.length === 0) return { entry: id };
  if (kind === 'artifact' && id && tail.length <= 1) {
    assertArtifactId(id);
    if (tail.length) assertAttachmentFilename(tail[0]);
    return { artifact: id, ...(tail.length ? { filename: tail[0] } : {}) };
  }
  throw new Error('Expected a project, action, entry, or artifact handle, or an Aside URL for one of these objects.');
}

export function parseShowTarget(target: string): ShowTarget {
  const reference = parseResourceUrl(target);
  if (reference) {
    const { instance, ...local } = reference;
    const selected = instance === undefined ? {} : { instanceId: instance };
    const params = local.query ?? new URLSearchParams();
    if ([...params.keys()].some(key => !['source', 'search', 'view', 'range', 'order'].includes(key) || params.getAll(key).length !== 1)) {
      throw new Error('Aside show URLs accept view, source, search, range and order once each.');
    }
    const filters: ShowArgs = {};
    if (params.has('source')) filters.source = parseShowSource(params.get('source')!);
    const phrase = params.get('search')?.trim();
    if (phrase) filters.search = phrase;
    const resource = local.target;
    if (resource.kind === 'artifact') assertArtifactId(resource.id);
    if (local.region === undefined && local.fragment === undefined && [...params.keys()].every(key => key === 'source' || key === 'search')) {
      switch (resource.kind) {
        case 'instance': return { ...selected, args: filters };
        case 'project':
        case 'action': return { ...selected, args: { ...filters, [resource.kind]: resource.id, detail: true } };
        case 'entry': return { ...selected, args: { ...filters, entry: resource.id } };
        case 'artifact': return { ...selected, args: { ...filters, artifact: resource.id, ...(resource.filename === undefined ? {} : { filename: resource.filename }) } };
        case 'asset': return { ...selected, args: { ...filters, asset: resource.path } };
      }
    }
    return { ...selected, args: { url: formatResourceUrl(local) } };
  }
  if (parseDateHandle(target)) return { args: { url: target } };
  // Calendar markers and existing qualified view bookmarks have a separate grammar.
  const match = /^aside:\/\/([^/?#]+)(?:\/([^?#]*))?(?:\?([^#]*))?$/.exec(target);
  if (!match || !isInstanceAddress(match[1])) throw new Error('Expected an Aside URL such as aside:/project/<id> or aside://<instance>/project/<id>.');
  const instanceId = match[1];
  let source: string | undefined;
  let search: string | undefined;
  if (match[3] !== undefined) {
    const parameters = [...new URLSearchParams(match[3])];
    const names = new Set<string>();
    for (const [name, value] of parameters) {
      if (!['source', 'search'].includes(name) || names.has(name)) throw new Error('Aside show URLs accept source and search once each.');
      names.add(name);
      if (name === 'source') source = parseShowSource(value);
      else if (value.trim()) search = value.trim();
    }
  }
  const result = (args: ShowArgs): ShowTarget => ({ instanceId, args: { ...args,
    ...(source === undefined ? {} : { source }), ...(search === undefined ? {} : { search }) } });
  // Calendar lifecycle suffixes locate the action; showing a link never changes it.
  const marker = parseMarker(target.split('?')[0]);
  if (marker) return result(targetArgs(['action', marker.actionId]));
  const rawRoute = match[2] ?? '';
  const route = rawRoute === '/' ? rawRoute : rawRoute.replace(/\/$/, '');
  if (!route) return result({});
  const parts = route.split('/').map(decodeURIComponent);
  if (parts.length === 1 && entryId(parts[0])) return result({ entry: parts[0] });
  return result(targetArgs(parts));
}
