import { assertAttachmentFilename } from './artifact-reference.js';
import { markdownReferenceText, rawDestinationView } from './markdown.js';
import { formatResourceUrl, parseResourceUrl, resourceUrlTokens } from './resource-url.js';

export interface MutationRefTarget {
  url: string;
  attachments?: ReadonlySet<string>;
  regions?: ReadonlySet<string>;
}

export function isMutationRefName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value);
}

// Work on the same visible destinations and bare tokens that establish Aside
// links. Source offsets let us retain surrounding Markdown and literal examples.
export function resolveMutationRefs(markdown: string, refs: ReadonlyMap<string, MutationRefTarget>): { markdown: string; errors: string[] } {
  // Escapes and character entities can spell a URL in an explicit destination.
  if (!/aside:\/ref|[\\&]/i.test(markdown)) return { markdown, errors: [] };
  // Record readers trim the body. Scan that same text so leading spaces
  // cannot hide a live first-line link as indented code. Keep source offsets.
  const body = markdown.trim();
  const offset = markdown.indexOf(body);
  const changes: {index: number; end: number; url: string}[] = [];
  const errors = new Set<string>();
  const capture = (value: string, raw: string, index: number, literalUrl = false) => {
    const parsed = /^aside:(\/[^?#]*)([?#].*)?$/i.exec(value);
    if (!parsed) return;
    const [, path, view = ''] = parsed;
    if (path !== '/ref' && !path.startsWith('/ref/')) return;
    const [name, ...tail] = path.slice('/ref/'.length).split('/');
    const isRegion = tail.length === 2 && tail[0] === 'region';
    if (!isMutationRefName(name) || tail.includes('') || (tail.length > 1 && !isRegion)) {
      errors.add(`Invalid mutation ref ${JSON.stringify(raw)}. Use aside:/ref/<name>, aside:/ref/<name>/region/<id>, or aside:/ref/<name>/<filename>.`);
      return;
    }
    const target = refs.get(name);
    if (target === undefined) {
      errors.add(`Unknown ref ${JSON.stringify(name)} in ${JSON.stringify(raw)}.`);
      return;
    }
    if (tail.length === 1 && !target.url.startsWith('aside:/artifact/')) {
      errors.add(`Attachment in ${JSON.stringify(raw)} requires an artifact ref.`);
      return;
    }
    const resolved = parseResourceUrl([target.url, ...tail].join('/') + view);
    if (!resolved || /\p{Surrogate}/u.test(value)) {
      errors.add(`Invalid mutation ref URL ${JSON.stringify(raw)}.`);
      return;
    }
    if (resolved.region !== undefined && !target.regions?.has(resolved.region)) {
      errors.add(`Unknown region ${JSON.stringify(resolved.region)} on ref ${JSON.stringify(name)} in ${JSON.stringify(raw)}.`);
      return;
    }
    try {
      if (resolved.target.kind === 'artifact' && resolved.target.filename !== undefined) {
        const file = resolved.target.filename;
        assertAttachmentFilename(file);
        if (!target.attachments?.has(file)) {
          errors.add(`Unknown attachment ${JSON.stringify(file)} on ref ${JSON.stringify(name)} in ${JSON.stringify(raw)}.`);
          return;
        }
      }
      // Only the resource path changes. Preserve query and fragment spelling,
      // including HTML entities, as interpreted by the original link context.
      const suffix = view && (literalUrl ? view : rawDestinationView(raw));
      const url = formatResourceUrl({ target: resolved.target, region: resolved.region }) + suffix;
      changes.push({ index: offset + index, end: offset + index + raw.length, url });
    } catch {
      errors.add(`Invalid mutation ref URL ${JSON.stringify(raw)}.`);
    }
  };
  const { prose } = markdownReferenceText(body, capture);
  for (const {raw, index} of resourceUrlTokens(prose)) capture(raw, raw, index, true);
  if (errors.size || !changes.length) return { markdown, errors: [...errors] };
  let end = 0;
  const pieces: string[] = [];
  for (const change of changes.sort((a, b) => a.index - b.index)) {
    pieces.push(markdown.slice(end, change.index), change.url);
    end = change.end;
  }
  return { markdown: pieces.join('') + markdown.slice(end), errors: [] };
}
