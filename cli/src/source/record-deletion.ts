import {isDeepStrictEqual} from 'node:util';
import {isSeq, parseDocument} from 'yaml';
import {ENTRY_FENCE, ENTRY_PREAMBLE, parseEntryBlock, parseWeeklyFile, splitFrontMatter} from '../core/parser.js';

export function removeWeeklyEntry(source: string, filename: string, id: string): string {
  const header = splitFrontMatter(source);
  if (!header.present) throw new Error(`Cannot locate weekly front matter in ${filename}.`);
  const {body} = header;
  const preambles = [...body.matchAll(new RegExp(ENTRY_PREAMBLE.source, 'gm'))];
  const startOffset = source.length - body.length;
  let updated: string | undefined;
  for (let i = 0; i <= preambles.length; i++) {
    const preamble = preambles[i - 1];
    const end = preambles[i]?.index ?? body.length;
    const bodyStart = preamble ? preamble.index + preamble[0].length : 0;
    const segment = body.slice(bodyStart, end);
    const fence = segment.match(ENTRY_FENCE);
    if (!fence || parseEntryBlock(fence[1]).value.created !== id) continue;
    if (updated !== undefined) throw new Error(`Entry "${id}" is ambiguous in ${filename}.`);
    // Older files can open with an entry fence directly after the header.
    // Preserve that initial padding and other bytes outside the deleted block.
    const start = preamble?.index ?? segment.lastIndexOf('\n', segment.indexOf('```entry')) + 1;
    updated = source.slice(0, startOffset + start) + body.slice(end);
  }
  if (updated === undefined) throw new Error(`Entry "${id}" is missing from ${filename}.`);
  const {value: before} = parseWeeklyFile(source, filename);
  const {value: after} = parseWeeklyFile(updated, filename);
  if (!isDeepStrictEqual(after, {...before, entries: before.entries.filter(entry => entry.meta.created !== id)})) {
    throw new Error(`Deleting entry "${id}" would change other weekly content in ${filename}.`);
  }
  return updated;
}

function indexValue(item: unknown): string | undefined {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return;
  const id = (item as {id?: unknown}).id;
  if (typeof id === 'string' || typeof id === 'boolean' || typeof id === 'number') return String(id);
}

/** Remove only the requested rows while retaining comments, formatting, and
 * authored extensions on other rows. Reject edits that break shared aliases. */
export function removeIndexRows(source: string, id: string, path: string): string | undefined {
  const invalid = () => new Error(`Cannot remove index rows safely from ${path}. Repair the index and retry.`);
  const document = parseDocument(source, {keepSourceTokens: true});
  if (document.errors.length) throw invalid();
  const sequence = document.contents;
  if (!isSeq(sequence)) return;
  let rows: unknown;
  try {rows = document.toJS();}
  catch {throw invalid();}
  if (!Array.isArray(rows)) throw invalid();
  const remove = rows.map(row => indexValue(row) === id);
  if (!remove.includes(true)) return;
  const token = sequence.srcToken;
  if (!token) throw invalid();
  const edits: {start: number; end: number; text?: string}[] = [];
  const firstRemaining = remove.indexOf(false);
  if (token.type === 'block-seq') {
    for (const [index, item] of sequence.items.entries()) {
      if (!remove[index]) continue;
      const marker = token.items[index].start.find(part => part.type === 'seq-item-ind');
      if (!marker || !item?.range) throw invalid();
      if (firstRemaining === -1 && index === 0) {
        edits.push({start: marker.offset, end: item.range[2], text: source.includes('\r\n') ? '[]\r\n' : '[]\n'});
      } else {
        edits.push({start: marker.offset - marker.indent, end: item.range[2]});
      }
    }
  } else {
    for (const [index, item] of token.items.entries()) {
      const comma = item.start.find(part => part.type === 'comma');
      if (comma && (remove[index] || index === firstRemaining || firstRemaining === -1)) {
        edits.push({start: comma.offset, end: comma.offset + 1});
      }
      if (!remove[index]) continue;
      const range = sequence.items[index]?.range;
      if (!range) throw invalid();
      const prefix = item.start.find(part => part.type === 'anchor' || part.type === 'tag');
      edits.push({start: prefix?.offset ?? range[0], end: range[1]});
    }
  }
  const pieces: string[] = [];
  let offset = 0;
  for (const {start, end, text = ''} of edits.sort((a, b) => a.start - b.start)) {
    if (start < offset) throw invalid();
    pieces.push(source.slice(offset, start), text);
    offset = end;
  }
  const updated = pieces.concat(source.slice(offset)).join('');
  const after = parseDocument(updated);
  try {
    if (after.errors.length || !isDeepStrictEqual(after.toJS(), rows.filter((_, index) => !remove[index]))) throw invalid();
  } catch {throw invalid();}
  return updated;
}
