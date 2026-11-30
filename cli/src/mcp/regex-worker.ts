import { parentPort } from 'node:worker_threads';
import { errorMessage } from '../core/error.js';
import { BULK_MARKDOWN_MAX_MATCHES } from '../core/system-config.js';
import type { RegexWorkerRequest } from './search.js';

function capture(match: RegExpExecArray, token: string): string {
  const index = Number(token);
  if (index > 0 && index < match.length) return match[index] ?? '';
  const first = Number(token[0]);
  if (token.length === 2 && first > 0 && first < match.length) return (match[first] ?? '') + token[1];
  return '$' + token;
}

function substitute(text: string, match: RegExpExecArray, template: string, tokens: RegExpMatchArray[], append: (text: string) => void) {
  let next = 0;
  for (const token of tokens) {
    append(template.slice(next, token.index));
    switch (token[1]) {
      case '$': append('$'); break;
      case '&': append(match[0]); break;
      case '`': append(text.slice(0, match.index)); break;
      case "'": append(text.slice(match.index + match[0].length)); break;
      default:
        append(token[1].startsWith('<') ? match.groups![token[1].slice(1, -1)] ?? '' : capture(match, token[1]));
    }
    next = token.index! + token[0].length;
  }
  append(template.slice(next));
}

function replace(job: Extract<RegexWorkerRequest, {operation: 'replace'}>): string[] {
  const regex = job.find.regex === undefined ? undefined : new RegExp(job.find.regex, 'g');
  const literal = job.find.literal;
  const template = job.replacement;
  const tokens = regex ? [...template.matchAll(/\$(\$|&|`|'|\d{1,2})/g)] : [];
  const namedTokens = regex ? [...template.matchAll(/\$(\$|&|`|'|\d{1,2}|<[^>]*>)/g)] : [];
  let bytes = 0, matches = 0;
  return job.texts.map(text => {
    const chunks: string[] = [], pieces: string[] = [];
    let end = 0, previousCodeUnit = 0;
    // Bound the output before joining pieces. Prefix/suffix substitutions and
    // zero-width matches can expand a small input far beyond its source size.
    const append = (part: string) => {
      if (!part.length) return;
      const first = part.charCodeAt(0);
      const joinsSurrogatePair = previousCodeUnit >= 0xd800 && previousCodeUnit <= 0xdbff && first >= 0xdc00 && first <= 0xdfff;
      bytes += Buffer.byteLength(part) - (joinsSurrogatePair ? 2 : 0);
      if (bytes > job.maxOutputBytes) throw new Error('Replacement output is too large. Narrow the query or use a shorter replacement.');
      previousCodeUnit = part.charCodeAt(part.length - 1);
      // Many small captures can otherwise keep millions of array entries and
      // temporary substrings alive until the whole body is joined.
      pieces.push(part);
      if (pieces.length === 1024) {
        chunks.push(pieces.join(''));
        pieces.length = 0;
      }
    };
    const appendMatch = (index: number, length: number) => {
      if (++matches > BULK_MARKDOWN_MAX_MATCHES) throw new Error('Replacement has too many matches. Narrow the query or match a longer pattern.');
      append(text.slice(end, index));
      end = index + length;
    };
    if (regex) {
      for (let match = regex.exec(text); match; match = regex.exec(text)) {
        appendMatch(match.index, match[0].length);
        substitute(text, match, template, match.groups === undefined ? tokens : namedTokens, append);
        // Advance one UTF-16 code unit after an empty match, as String.replace
        // does for a global ECMAScript regex without the Unicode flag.
        if (!match[0].length) regex.lastIndex++;
      }
    } else if (literal) {
      for (let index = text.indexOf(literal); index !== -1; index = text.indexOf(literal, end)) {
        appendMatch(index, literal.length);
        append(template);
      }
    }
    append(text.slice(end));
    if (!chunks.length) return pieces.join('');
    chunks.push(pieces.join(''));
    return chunks.join('');
  });
}

parentPort!.on('message', (job: RegexWorkerRequest) => {
  try {
    if (job.operation === 'replace') {
      parentPort!.postMessage({ id: job.id, replacements: replace(job) });
      return;
    }
    const regex = new RegExp(job.pattern, 'i');
    const indices: number[] = [];
    for (let index = 0; index < job.texts.length; index++) {
      if (job.texts[index].some(text => regex.test(text))) indices.push(index);
    }
    parentPort!.postMessage({ id: job.id, indices });
  } catch (error) {
    parentPort!.postMessage({ id: job.id, error: errorMessage(error) });
  }
});
