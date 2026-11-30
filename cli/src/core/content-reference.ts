// Direct content links, separate from tagged/contextual record associations.
// Query and validation share this scanner; callers resolve targets themselves.
import { markdownReferenceText } from './markdown.js';
import { parseArtifactHandle } from './artifact-reference.js';
import { ID_CHAR, NAMED_HANDLE, resolveRelativePath, safeDecode } from './record-reference.js';

type ContentReferenceKind = 'entry' | 'project' | 'action' | 'artifact';
export interface ContentReference {
  kind: ContentReferenceKind;
  id: string;
  filename?: string;
  // A file link must resolve to the actual containing file, not just a stem.
  filePath?: string;
}
type ResolveFileAlias = (path: string) => string | undefined;

const bareHandle = /(?<![\p{L}\p{N}_/\\])#(?:entry|project|action|artifact)\/[^\s<>()[\]{}"'`]+/gu;
const entryId = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?`;
const entryHandle = new RegExp(`^#entry/(${entryId})$`);
// Inline entity links end at punctuation outside the ID alphabet, even when
// the sentence continues without whitespace. Attachment names can include it.
const bareEntityPrefix = new RegExp(`^#(?:project|action)/${ID_CHAR}+|^#entry/${entryId}(?!${ID_CHAR}|[:/+])`, 'u');

export function parseContentHandle(target: string): ContentReference | undefined {
  const artifact = parseArtifactHandle(target);
  if (artifact) return { kind: 'artifact', ...artifact };
  const decoded = safeDecode(target);
  const entity = NAMED_HANDLE.exec(decoded);
  if (entity) return { kind: entity[1] as 'project' | 'action', id: entity[2] };
  const entry = entryHandle.exec(decoded);
  return entry ? { kind: 'entry', id: entry[1] } : undefined;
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
  const entry = parseContentHandle(target.startsWith('entry/') ? `#${target}` : `#entry/${target}`);
  return entry && { ...entry, filePath: path };
}

export function extractContentReferences(markdown: string, baseFile: string, roots: readonly string[] = [], resolveAlias?: ResolveFileAlias): ContentReference[] {
  const { destinations, prose } = markdownReferenceText(markdown);
  const out: ContentReference[] = [];
  for (const destination of destinations) {
    const normalized = normalizeAbsoluteDestination(baseFile, destination, roots, resolveAlias);
    const reference = parseContentHandle(destination) ?? (normalized === undefined ? undefined : parseFileReference(baseFile, normalized, resolveAlias));
    if (reference) out.push(reference);
  }
  for (const match of prose.matchAll(bareHandle)) {
    const reference = parseContentHandle(match[0].replace(/[.,;:!?]+$/g, ''))
      ?? parseContentHandle(bareEntityPrefix.exec(match[0])?.[0] ?? '');
    if (reference) out.push(reference);
  }
  return out;
}
