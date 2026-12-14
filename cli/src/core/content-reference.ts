// Direct content links, separate from tagged/contextual record associations.
// Query and validation share this scanner; callers resolve targets themselves.
import { markdownReferenceText } from './markdown.js';
import { resolveRelativePath, safeDecode } from './record-reference.js';
import { projectionId, type OccurrenceIdentity } from './recurrence.js';
import { formatResourceUrl, isLocalResourceUrl, matchResourceUrls, parseResourceUrl, type ResourceTarget, type ResourceUrl } from './resource-url.js';

type ContentReferenceKind = 'entry' | 'project' | 'action' | 'artifact';
export interface ContentReference {
  kind: ContentReferenceKind;
  id: string;
  filename?: string;
  occurrence?: OccurrenceIdentity;
  authoredTarget?: ResourceTarget;
  // A file link must resolve to the actual containing file, not just a stem.
  filePath?: string;
}
type ResolveFileAlias = (path: string) => string | undefined;
const sidebarEntryId = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;

export function contentReferenceForResource(url: ResourceUrl, resolveAlias?: ResolveFileAlias, includeOwners = false): ContentReference | undefined {
  const target = url.target;
  switch (target.kind) {
    case 'entry':
    case 'project':
    case 'action':
    case 'artifact': return target;
    case 'occurrence': {
      const occurrence = { template: target.templateId, original: target.original };
      return { kind: 'action', id: projectionId(occurrence), occurrence };
    }
    case 'automation':
      return includeOwners && target.projectId !== undefined ? { kind: 'project', id: target.projectId, authoredTarget: target } : undefined;
    case 'delegation': {
      if (!includeOwners) return;
      if (target.original === undefined) return { kind: 'action', id: target.actionId, authoredTarget: target };
      const occurrence = { template: target.actionId, original: target.original };
      return { kind: 'action', id: projectionId(occurrence), occurrence, authoredTarget: target };
    }
    case 'asset': {
      const path = target.path.split('/').map(encodeURIComponent).join('/');
      const fragment = url.fragment === undefined ? '' : '#' + encodeURIComponent(url.fragment);
      return parseFileReference('aside.md', './' + path + fragment, resolveAlias);
    }
  }
}

export function parseContentHandle(target: string, localAuthority?: string): ContentReference | undefined {
  const url = parseResourceUrl(target);
  return url && url.region === undefined && isLocalResourceUrl(url, localAuthority) ? contentReferenceForResource(url) : undefined;
}

export function contentReferenceHandle(reference: ContentReference): string {
  if (reference.authoredTarget) return formatResourceUrl({target: reference.authoredTarget});
  if (reference.occurrence) return formatResourceUrl({
    target: { kind: 'occurrence', templateId: reference.occurrence.template, original: reference.occurrence.original },
  });
  if (reference.kind === 'artifact') return formatResourceUrl({target: {kind: 'artifact', id: reference.id, filename: reference.filename}});
  return formatResourceUrl({target: {kind: reference.kind, id: reference.id}});
}

// Disk adapters provide the authored root and its real path. Normalization is
// lexical and portable: no lookup/following of an outside filesystem target.
function normalizeAbsoluteDestination(baseFile: string, destination: string, roots: readonly string[], resolveAlias?: ResolveFileAlias): string | undefined {
  if (!destination.startsWith('/')) return destination;
  const boundary = destination.search(/[?#]/);
  const rawPath = boundary < 0 ? destination : destination.slice(0, boundary);
  const suffix = boundary < 0 ? '' : destination.slice(boundary);
  const absolute = safeDecode(rawPath);
  const normalize = (path: string) => {
    const segments: string[] = [];
    for (const segment of path.split('/')) {
      if (!segment || segment === '.') continue;
      if (segment === '..') segments.pop();
      else segments.push(segment);
    }
    return `/${segments.join('/')}`;
  };
  const target = normalize(absolute);
  const relativeDestination = (path: string) => {
    const depth = baseFile.split('/').length - 1;
    // Encode the already-decoded path once; resolveRelativePath decodes it.
    const relative = path.split('/').map(encodeURIComponent).join('/');
    return `${'../'.repeat(depth)}${relative}${suffix}`;
  };
  for (const root of roots) {
    const prefix = `${normalize(root).replace(/\/$/, '')}/`;
    if (target.startsWith(prefix)) return relativeDestination(target.slice(prefix.length));
  }
  const alias = resolveAlias?.(target);
  return alias === undefined ? undefined : relativeDestination(alias);
}

export function parseFileReference(baseFile: string, destination: string, resolveAlias?: ResolveFileAlias): ContentReference | undefined {
  const authoredPath = resolveRelativePath(baseFile, destination);
  if (authoredPath === null) return undefined;
  const path = resolveAlias?.(authoredPath) ?? authoredPath;
  const record = /^(projects|actions|artifacts)\/[^/]+\/([^/]+)\.md$/.exec(path);
  if (record) return { kind: record[1].slice(0, -1) as 'project' | 'action' | 'artifact', id: record[2], filePath: path };
  const attachment = /^artifacts\/[^/]+\/([^/]+)\/([^/]+)$/.exec(path);
  if (attachment) return { kind: 'artifact', id: attachment[1], filename: attachment[2], filePath: path };
  if (!/^notes\/[^/]+\/[^/]+\.md$/.test(path)) return undefined;
  const fragment = destination.indexOf('#');
  if (fragment < 0) return undefined; // The weekly container is not an entry.
  const target = safeDecode(destination.slice(fragment + 1));
  const entry = parseContentHandle(target.startsWith('entry/') ? 'aside:/' + target : 'aside:/entry/' + target);
  return entry && { ...entry, filePath: path };
}

export function resourceViewReferences(query: URLSearchParams | undefined, localAuthority?: string): ContentReference[] {
  const source = query?.get('source');
  const attachment = source ? parseContentHandle(source, localAuthority) : undefined;
  return attachment?.kind === 'artifact' && attachment.filename !== undefined ? [attachment] : [];
}

// Sidebar targets are direct handles or native routes. Only the navigational
// positions carry references; a literal search or raw label is presentation.
export function extractSidebarContentReferences(value: string, localAuthority: string | undefined, resolveFileAlias: (path: string) => string | undefined, includeOwners: boolean): ContentReference[] {
  const url = parseResourceUrl(value);
  if (url) {
    if (!isLocalResourceUrl(url, localAuthority)) return [];
    const direct = contentReferenceForResource(url, resolveFileAlias, includeOwners);
    return [...(direct ? [direct] : []), ...resourceViewReferences(url.query, localAuthority)];
  }
  const native = /^aside:(?:\/\/([^/?#]+))?\/([^?#]*)(?:\?([^#]*))?$/.exec(value);
  if (!native || native[1] !== undefined && native[1] !== localAuthority) return [];
  const route = native[2].split('/');
  const [head, id] = route;
  const references: ContentReference[] = [];
  const focused = id && (head === 'project' || head === 'action' || head === 'entry');
  const tail = (focused ? route.slice(2) : route).map(safeDecode);
  const jump = tail.length === 1 && sidebarEntryId.test(tail[0]);
  const document = tail[0] === 'artifact' && (tail.length === 2 || tail.length === 3)
    || tail[0] === 'asset' && tail.length > 1;
  const detail = tail.length === 1 && tail[0] === 'detail';
  const date = tail[0] === 'date' && (tail.length === 2 || tail.length === 3);
  const plain = focused ? tail.length === 0 : native[2] === '';
  if (!(plain || document || ((!focused || head !== 'entry') && (jump || detail || date)))) return [];
  if (focused) references.push({kind: head, id: safeDecode(id)});
  if (jump) references.push({kind: 'entry', id: tail[0]});
  if (tail[0] === 'artifact' && (tail.length === 2 || tail.length === 3)) {
    references.push({kind: 'artifact', id: tail[1], filename: tail[2]});
  }
  if (tail[0] === 'asset' && tail.length > 1) {
    const path = tail.slice(1).flatMap(segment => segment.split('/')).map(encodeURIComponent).join('/');
    const asset = parseFileReference('aside.md', `./${path}`, resolveFileAlias);
    if (asset) references.push(asset);
  }
  return [...references, ...resourceViewReferences(new URLSearchParams(native[3]), localAuthority)];
}

export function extractContentReferences(markdown: string, baseFile: string, roots: readonly string[] = [],
  resolveAlias?: ResolveFileAlias, options: { localAuthority?: string; includeOwners?: boolean; includeViewDependencies?: boolean } = {}): ContentReference[] {
  const { destinations, prose } = markdownReferenceText(markdown);
  const out: ContentReference[] = [];
  const addResource = (url: ResourceUrl) => {
    if (!isLocalResourceUrl(url, options.localAuthority)) return;
    const reference = contentReferenceForResource(url, resolveAlias, options.includeOwners);
    if (reference) out.push(reference);
    if (options.includeViewDependencies) out.push(...resourceViewReferences(url.query, options.localAuthority));
  };
  for (const destination of destinations) {
    const url = parseResourceUrl(destination);
    if (url) {
      addResource(url);
      continue;
    }
    const normalized = normalizeAbsoluteDestination(baseFile, destination, roots, resolveAlias);
    const reference = normalized === undefined ? undefined : parseFileReference(baseFile, normalized, resolveAlias);
    if (reference) out.push(reference);
  }
  for (const { url } of matchResourceUrls(prose)) addResource(url);
  return out;
}
