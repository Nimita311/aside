import { toKebabCase } from './slug.js';
import { isCalendarDate } from './scheduling.js';
import type { Artifact } from './types.js';
import { formatResourceUrl, isLocalResourceUrl, markdownResourceCandidates, parseResourceUrl, type ResourceUrl } from './resource-url.js';

export interface ArtifactReference {
  id: string;
  filename?: string;
}

export interface ArtifactReferenceSource {
  handle: string;
  markdown: string;
  projects?: string[];
  actions?: string[];
}

// An empty Markdown body with one attachment uses that file as its content.
export function artifactContentFilename(artifact: Artifact): string | undefined {
  return !artifact.body.trim() && artifact.frontMatter.attachments?.length === 1
    ? artifact.frontMatter.attachments[0]
    : undefined;
}

export function assertArtifactId(id: string): void {
  const match = id.match(/^(\d{4}-\d{2}-\d{2})-(.+)$/u);
  if (!match || toKebabCase(match[2]) !== match[2] || !isCalendarDate(match[1])) throw new Error(`Invalid artifact id: ${id}`);
}

const utf8 = new TextEncoder();

export function assertAttachmentFilename(filename: string): void {
  if (!filename || filename === '.' || filename === '..' || /[/\\\x00-\x1f\x7f]/.test(filename) || utf8.encode(filename).length > 255) {
    throw new Error(`Attachment filename must be a single filename: ${filename}`);
  }
}

export function artifactHandle(id: string, filename?: string): string {
  assertArtifactId(id);
  if (filename !== undefined) assertAttachmentFilename(filename);
  return formatResourceUrl({ target: { kind: 'artifact', id, filename } });
}

export function parseArtifactHandle(target: string, localAuthority?: string): ArtifactReference | undefined {
  const url = parseResourceUrl(target);
  if (url?.region === undefined) return artifactReference(url, localAuthority);
}

function artifactReference(url: ResourceUrl | undefined, localAuthority?: string): ArtifactReference | undefined {
  if (url?.target.kind !== 'artifact' || !isLocalResourceUrl(url, localAuthority)) return;
  const { id, filename } = url.target;
  return filename === undefined ? { id } : { id, filename };
}

export function extractArtifactReferences(markdown: string, localAuthority?: string): ArtifactReference[] {
  return markdownResourceCandidates(markdown).flatMap(destination => {
    const ref = artifactReference(parseResourceUrl(destination), localAuthority);
    if (ref) return [ref];
    // Preserve unusable local attachment spellings for the validator, without
    // interpreting them as URLs or passing them to filesystem operations.
    const match = /^aside:(?:\/\/([^/?#]+))?\/artifact\/([^/?#]+)(?:\/([^?#]*))?(?:[?#].*)?$/i.exec(destination);
    if (!match || /\s/.test(destination) || match[1] !== undefined && match[1] !== localAuthority) return [];
    try {
      const id = decodeURIComponent(match[2]);
      const filename = match[3] === undefined ? undefined : decodeURIComponent(match[3]);
      try {
        artifactHandle(id, filename);
        return [];
      } catch { return [filename === undefined ? { id } : { id, filename }]; }
    } catch { return []; }
  });
}

export function artifactRecordPath(id: string): string {
  assertArtifactId(id);
  return `artifacts/${id.slice(0, 4)}/${id}.md`;
}

export function artifactAttachmentRelativePath(id: string, filename: string): string {
  assertArtifactId(id);
  assertAttachmentFilename(filename);
  return `artifacts/${id.slice(0, 4)}/${id}/${filename}`;
}
