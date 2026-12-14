import { isInstanceId } from './identity.js';
import { markdownReferenceText } from './markdown.js';
import { isCalendarDate, isWallMinute } from './scheduling.js';

export type ResourceTarget =
  | { kind: 'instance' }
  | { kind: 'entry'; id: string }
  | { kind: 'project'; id: string }
  | { kind: 'action'; id: string }
  | { kind: 'artifact'; id: string; filename?: string }
  | { kind: 'asset'; path: string }
  | { kind: 'automation'; name: string; projectId?: string }
  | { kind: 'delegation'; actionId: string; original?: string }
  | { kind: 'automation-run'; id: string }
  | { kind: 'occurrence'; templateId: string; original: string };

export interface ResourceUrl {
  instance?: string;
  target: ResourceTarget;
  region?: string;
  query?: URLSearchParams;
  fragment?: string;
}

export const NAMED_RESOURCE_ID = /^[\p{L}\p{N}\p{M}_-]+$/u;
const entryTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::[0-5]\d)?$/;
const occurrenceTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const forbiddenPathChar = /[/\\\x00-\x1f\x7f]/;
const forbiddenTokenChar = /[\s\x00-\x1f\x7f<>"\\]/;

function isFileSegment(segment: string): boolean {
  return !!segment && segment !== '.' && segment !== '..' && !forbiddenPathChar.test(segment);
}

function isOccurrenceOriginal(original: string): boolean {
  return isCalendarDate(original) || isWallMinute(original)
    || occurrenceTimestamp.test(original) && Number.isFinite(Date.parse(original));
}

// Protect names made entirely of one or two dots from normalization by HTTP
// URLs. Escape the leading tilde in literal names so all spellings round-trip.
function percentEncode(char: string): string {
  return `%${char.charCodeAt(0).toString(16).toUpperCase()}`;
}

function escapeProsePunctuation(value: string): string {
  return value.replace(/[.,;:!?]+$/, tail => Array.from(tail, percentEncode).join(''));
}

function encodeSegment(segment: string): string {
  if (segment === '.' || segment === '..') return '~' + '%2E'.repeat(segment.length);
  return escapeProsePunctuation(encodeURIComponent(segment).replace(/[!'()*~]/g, percentEncode));
}

function decodeSegment(segment: string): string {
  if (/^~(?:\.|%2e){1,2}$/i.test(segment)) return decodeURIComponent(segment.slice(1));
  return decodeURIComponent(segment);
}

export function formatResourcePath(target: ResourceTarget): string {
  let parts: string[];
  switch (target.kind) {
    case 'instance': return '/';
    case 'entry':
    case 'project':
    case 'action':
    case 'automation-run': parts = [target.kind, target.id]; break;
    case 'artifact': parts = [target.kind, target.id, ...(target.filename === undefined ? [] : [target.filename])]; break;
    case 'asset': parts = [target.kind, ...target.path.split('/')]; break;
    case 'automation': parts = [...(target.projectId === undefined ? [] : ['project', target.projectId]), 'automation', target.name]; break;
    case 'delegation': parts = ['action', target.actionId, ...(target.original === undefined ? [] : ['occurrence', target.original]), 'delegation']; break;
    case 'occurrence': parts = ['action', target.templateId, 'occurrence', target.original]; break;
  }
  return '/' + parts.map((segment, index) => {
    const encoded = encodeSegment(segment);
    return (target.kind === 'entry' && index === 1) || (target.kind === 'occurrence' || target.kind === 'delegation') && index === 3
      ? encoded.replace(/%3A/gi, ':') : encoded;
  }).join('/');
}

function resourceTarget(parts: string[]): ResourceTarget | undefined {
  if (!parts.length) return { kind: 'instance' };
  const [kind, id, ...tail] = parts;
  if (!id || parts.some(part => !part || part.includes('\0'))) return;
  if (kind === 'entry') {
    if (!tail.length && entryTimestamp.test(id) && isWallMinute(id.slice(0, 16))) return { kind, id };
  } else if (kind === 'project' && NAMED_RESOURCE_ID.test(id)) {
    if (!tail.length) return { kind, id };
    if (tail.length === 2 && tail[0] === 'automation' && tail[1].trim()) return { kind: 'automation', projectId: id, name: tail[1] };
  } else if (kind === 'action' && NAMED_RESOURCE_ID.test(id)) {
    if (!tail.length) return { kind, id };
    if (tail.length === 1 && tail[0] === 'delegation') return { kind: 'delegation', actionId: id };
    if (tail[0] === 'occurrence' && tail[1] && isOccurrenceOriginal(tail[1])) {
      if (tail.length === 2) return { kind: 'occurrence', templateId: id, original: tail[1] };
      if (tail.length === 3 && tail[2] === 'delegation') return { kind: 'delegation', actionId: id, original: tail[1] };
    }
  } else if (kind === 'artifact' && NAMED_RESOURCE_ID.test(id)) {
    if (!tail.length) return { kind, id };
    if (tail.length === 1 && isFileSegment(tail[0])) return { kind, id, filename: tail[0] };
  } else if (kind === 'asset' && [id, ...tail].every(isFileSegment)) {
    return { kind, path: [id, ...tail].join('/') };
  } else if (kind === 'automation' && !tail.length && id.trim()) {
    return { kind, name: id };
  } else if (kind === 'automation-run' && !tail.length && isFileSegment(id)) {
    return { kind, id };
  }
}

function canOwnRegion(target: ResourceTarget): boolean {
  return target.kind === 'entry' || target.kind === 'project' || target.kind === 'action' || target.kind === 'occurrence'
    || target.kind === 'artifact' && target.filename === undefined;
}

function pathSegments(path: string): string[] | undefined {
  if (path === '/') return [];
  if (!path.startsWith('/') || forbiddenTokenChar.test(path) || /[?#]/.test(path)) return;
  try { return path.slice(1).split('/').map(decodeSegment); }
  catch { return; }
}

export function parseResourcePath(path: string): ResourceTarget | undefined {
  const parts = pathSegments(path);
  if (parts) return resourceTarget(parts);
}

export function parseResourceUrl(value: string): ResourceUrl | undefined {
  if (forbiddenTokenChar.test(value)) return;
  const match = /^aside:(?:\/\/([^/?#]+))?(\/[^?#]*)(?:\?([^#]*))?(?:#(.*))?$/i.exec(value);
  if (!match) return;
  const [, instance, path, query, fragment] = match;
  if (instance !== undefined && !isInstanceId(instance)) return;
  const parts = pathSegments(path);
  if (!parts) return;
  // Asset paths can contain arbitrary /region/<id> segments. Only records
  // have named regions, and a single "region" can still name an attachment.
  let target = resourceTarget(parts);
  let region: string | undefined;
  if (!target && parts.at(-2) === 'region') {
    target = resourceTarget(parts.slice(0, -2));
    region = parts.at(-1)!;
    if (!target || !canOwnRegion(target) || !NAMED_RESOURCE_ID.test(region)) return;
  }
  if (!target) return;
  try {
    return { target, ...(instance === undefined ? {} : { instance }),
      ...(region === undefined ? {} : { region }),
      ...(query === undefined ? {} : { query: new URLSearchParams(query) }),
      ...(fragment === undefined ? {} : { fragment: decodeURIComponent(fragment) }) };
  } catch { return; }
}

export function formatResourceUrl(value: ResourceUrl): string {
  if (value.instance !== undefined && !isInstanceId(value.instance)) throw new Error('Expected a durable Aside instance ID.');
  if (value.region !== undefined && (!canOwnRegion(value.target) || !NAMED_RESOURCE_ID.test(value.region))) {
    throw new Error('Expected a record target and a valid region ID.');
  }
  const region = value.region === undefined ? '' : `/region/${encodeSegment(value.region)}`;
  const query = value.query?.toString().replace(/\*/g, percentEncode);
  const fragment = value.fragment === undefined ? ''
    : '#' + escapeProsePunctuation(encodeURIComponent(value.fragment).replace(/[!'()*]/g, percentEncode));
  return `aside:${value.instance === undefined ? '' : `//${value.instance}`}${formatResourcePath(value.target)}${region}${query ? `?${escapeProsePunctuation(query)}` : ''}${fragment}`;
}

// The browser opens the owning record and focuses its region in context.
export function resourceHash(reference: ResourceUrl): string {
  if (reference.region !== undefined) return `#region/${encodeURIComponent(reference.region)}`;
  return reference.fragment === undefined ? '' : `#${encodeURIComponent(reference.fragment)}`;
}

export function resourceUrlTokens(text: string): { raw: string; index: number; length: number }[] {
  const found: ReturnType<typeof resourceUrlTokens> = [];
  for (const match of text.matchAll(/(?<![\p{L}\p{N}\p{M}/\\=#])aside:\/[^\s<>()[\]{}"'*—–…、\x60]*/giu)) {
    let raw = match[0];
    const delimiter = /(?:_{1,3}|~~)$/.exec(text.slice(Math.max(0, match.index - 3), match.index))?.[0];
    if (delimiter && raw.endsWith(delimiter)) raw = raw.slice(0, -delimiter.length);
    raw = raw.replace(/[.,;:!?]+$/g, '');
    found.push({ raw, index: match.index, length: raw.length });
  }
  return found;
}

export function matchResourceUrls(text: string): { url: ResourceUrl; raw: string; index: number; length: number }[] {
  return resourceUrlTokens(text).flatMap(token => {
    const url = parseResourceUrl(token.raw);
    return url ? [{ ...token, url }] : [];
  });
}

export function markdownResourceCandidates(markdown: string): string[] {
  const { destinations, prose } = markdownReferenceText(markdown);
  return [...destinations, ...resourceUrlTokens(prose).map(token => token.raw)];
}

export function markdownResourceUrls(markdown: string): ResourceUrl[] {
  return markdownResourceCandidates(markdown).flatMap(destination => {
    const url = parseResourceUrl(destination);
    return url ? [url] : [];
  });
}

export function isLocalResourceUrl(url: ResourceUrl, localAuthority?: string): boolean {
  return url.instance === undefined || url.instance === localAuthority;
}
