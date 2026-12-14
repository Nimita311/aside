import {GraphQLError} from 'graphql';
import {formatTimestamp} from '../core/date.js';
import {errorMessage} from '../core/error.js';
import {linkId} from '../core/link-edits.js';
import {isMutationRefName, resolveMutationRefs, type MutationRefTarget} from '../core/mutation-reference.js';
import {parseRegions} from '../core/regions.js';
import {formatResourceUrl} from '../core/resource-url.js';
import {nextCaptureTime} from '../mcp/tools/capture.js';
import {readMarkdownSource} from '../mcp/tools/content-source.js';
import {prospectiveArtifactAttachments} from '../source/artifact-source.js';
import type {Store} from '../source/store.js';

type Kind = 'entry' | 'project' | 'action' | 'artifact';
interface RecordInput {
  ref?: string;
  name?: string;
  body?: string;
  body_file?: string;
  content?: string;
  content_file?: string;
  files?: {source: string; filename?: string}[];
}

export function checkMutationRefErrors(errors: string[], declared?: Iterable<string>): void {
  if (!errors.length) return;
  if (declared) {
    const labels = Array.from(declared, label => JSON.stringify(label)).join(', ') || 'none';
    errors.push(`Declared refs in this mutation field: ${labels}.`);
  }
  throw new GraphQLError(errors.join('\n'));
}

/** Normalized record inputs are private to one root mutation field. The ref
 * metadata stays here while the same input objects feed the ordinary writers. */
export class MutationReferences {
  private records: {input: RecordInput; path: string; kind?: Kind; ref?: string}[] = [];

  register(input: RecordInput, path: string, kind?: Kind): void {
    const ref = kind ? input.ref : undefined;
    if (kind) delete input.ref;
    this.records.push({input, path, kind, ref});
  }

  resolve(store: Store, now: Date): {now?: Date; entryTime?: Date} {
    const targets = new Map<string, MutationRefTarget>();
    const errors: string[] = [];
    let hasLinkErrors = false;
    let entryTime: Date | undefined;
    for (const {input, path, kind, ref} of this.records) {
      if (ref === undefined) continue;
      if (!kind || !isMutationRefName(ref)) {
        errors.push(`${path}.ref: Expected a nonempty label using ASCII letters, digits, underscores, or hyphens.`);
        continue;
      }
      if (targets.has(ref)) {
        errors.push(`${path}.ref: Duplicate ref ${JSON.stringify(ref)} in this mutation field.`);
        continue;
      }
      let id: string;
      if (kind === 'entry') {
        entryTime = nextCaptureTime(store, now);
        id = formatTimestamp(entryTime);
      } else {
        id = linkId({name: input.name!}, now);
      }
      const target: MutationRefTarget = {url: formatResourceUrl({target: {kind, id}})};
      if (kind === 'artifact') target.attachments = new Set(prospectiveArtifactAttachments(store, id, input.files));
      targets.set(ref, target);
    }
    // Snapshot all body files before checking forward or reciprocal region links.
    const drafts: {input: RecordInput; field: 'content' | 'body'; source: string; publicPath: string}[] = [];
    for (const {input, path, ref} of this.records) {
      const isEntry = input.content !== undefined || input.content_file !== undefined;
      const field = isEntry ? 'content' : 'body';
      const file = isEntry ? 'content_file' : 'body_file';
      const publicPath = `${path}.${input[file] === undefined ? 'body' : 'bodyFile'}`;
      let source: string | undefined;
      try {source = readMarkdownSource(input[field], input[file], field);}
      catch (error) {
        errors.push(`${publicPath}: ${errorMessage(error)}`);
        continue;
      }
      if (source === undefined) continue;
      const target = ref && targets.get(ref);
      if (target) {
        const parsed = parseRegions(source.trim());
        target.regions = new Set(parsed.regions.map(region => region.id));
        for (const message of parsed.errors) errors.push(`${publicPath}: ${message}`);
      }
      drafts.push({input, field, publicPath, source});
      delete input[file];
    }
    for (const {input, field, publicPath, source} of drafts) {
      const resolved = resolveMutationRefs(source, targets);
      for (const message of resolved.errors) {
        hasLinkErrors = true;
        errors.push(`${publicPath}: ${message}`);
      }
      input[field] = resolved.markdown;
    }
    checkMutationRefErrors(errors, hasLinkErrors ? targets.keys() : undefined);
    // Only labeled records require the writer to reuse the allocation clock.
    return targets.size ? {now, entryTime} : {};
  }
}
