import {createHash} from 'node:crypto';
import {ENTRY_FENCE, ENTRY_PREAMBLE, parseEntryBlock, splitFrontMatter} from '../core/parser.js';
import {parseRegions} from '../core/regions.js';
import type {SourceRecordKind} from './source-health.js';

export interface MarkdownBodyTarget {kind: SourceRecordKind; id: string}
export interface MarkdownBodyPatch extends MarkdownBodyTarget {path: string; text: string; replacement: string}
export interface MarkdownBodyEdit extends MarkdownBodyPatch {version: string}

interface BodyRange {
  start: number;
  end: number;
  text: string;
  prefix?: string;
  suffix?: string;
}

const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function trimmedBody(raw: string, offset: number): BodyRange {
  const text = raw.trim();
  const start = text ? offset + raw.length - raw.trimStart().length : offset;
  return {start, end: start + text.length, text};
}

function bodyRanges(file: string, source: string, target: MarkdownBodyTarget): Map<string, BodyRange> {
  const split = splitFrontMatter(source);
  if (!split.present) throw new Error(`Cannot locate the Markdown body in ${file}. Repair its front matter and preview again.`);
  const offset = source.length - split.body.length;
  const newline = source.match(/\r?\n/)?.[0] ?? '\n';
  if (target.kind !== 'entry') {
    const range = trimmedBody(split.body, offset);
    if (!split.body && !source.endsWith('\n')) range.prefix = source.endsWith('\r') ? '\n' : newline;
    return new Map([[target.id, range]]);
  }

  const ranges = new Map<string, BodyRange>();
  const preambles = [...split.body.matchAll(new RegExp(ENTRY_PREAMBLE.source, 'gm'))];
  for (let i = 0; i <= preambles.length; i++) {
    const previous = preambles[i - 1];
    const start = previous ? previous.index + previous[0].length : 0;
    const end = preambles[i]?.index ?? split.body.length;
    const segment = split.body.slice(start, end);
    const fence = segment.match(ENTRY_FENCE);
    if (!fence) {
      if (previous || segment.trimStart().startsWith('```entry')) throw new Error(`Cannot locate an entry body in ${file}. Repair its entry metadata and preview again.`);
      continue;
    }
    const {value: meta, issues} = parseEntryBlock(fence[1]);
    if (!meta.created || ranges.has(meta.created) || issues.some(issue => issue.code === 'invalid_yaml')) {
      throw new Error(`Cannot identify entries unambiguously in ${file}. Repair their metadata and preview again.`);
    }
    const raw = segment.slice(fence[0].length);
    const rawOffset = offset + start + fence[0].length;
    const range = trimmedBody(raw, rawOffset);
    if (!range.text) {
      // An empty entry can share its only trailing newline with the next entry.
      // An insertion must leave both fence and preamble on their own lines.
      const firstNewline = raw.indexOf('\n');
      range.start = range.end = rawOffset + (firstNewline < 0 ? raw.length : firstNewline + 1);
      if (firstNewline < 0) range.prefix = raw.endsWith('\r') ? '\n' : newline;
      if (preambles[i] && range.end === offset + end) range.suffix = newline;
    }
    ranges.set(meta.created, range);
  }
  return ranges;
}

export function renderMarkdownBodyEdits(path: string, source: string,
  edits: readonly (MarkdownBodyPatch & {version?: string})[],
): {version: string; text: string} {
  const first = edits[0];
  const version = createHash('sha256').update(source).digest('hex');
  const ranges = bodyRanges(path, source, first);
  const patches = edits.map(edit => {
    const range = ranges.get(edit.id);
    if (edit.path !== path || (edit.version !== undefined && edit.version !== version) || range?.text !== edit.text) {
      throw new Error(`Markdown source changed for ${edit.kind} ${edit.id}. Preview the edit again.`);
    }
    if (UNPAIRED_SURROGATE.test(edit.replacement)) throw new Error('The replacement is not valid Unicode text.');
    return {edit, range};
  }).filter(({edit}) => edit.replacement !== edit.text).sort((a, b) => a.range.start - b.range.start);
  const pieces: string[] = [];
  let offset = 0;
  for (const {edit, range} of patches) {
    const {errors} = parseRegions(edit.replacement.trim());
    if (errors.length) throw new Error(`Invalid regions in ${edit.kind} ${edit.id}. ${errors.join(' ')}`);
    pieces.push(source.slice(offset, range.start), range.prefix ?? '', edit.replacement, range.suffix ?? '');
    offset = range.end;
  }
  pieces.push(source.slice(offset));
  const draft = pieces.join('');

  const boundaryError = (cause?: unknown) => new Error(
    `The replacement changes Markdown record boundaries in ${path}. Edit the replacement and preview again.`, {cause});
  let after: Map<string, BodyRange>;
  try {after = bodyRanges(path, draft, first);}
  catch (error) {throw boundaryError(error);}
  const replaced = new Map(patches.map(({edit}) => [edit.id, edit.replacement.trim()]));
  if (after.size !== ranges.size || [...ranges].some(([id, before]) => after.get(id)?.text !== (replaced.get(id) ?? before.text))) {
    throw boundaryError();
  }
  return {version, text: draft};
}
