import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { errorMessage } from '../../core/error.js';
import { parseRegions } from '../../core/regions.js';

// Validate the final, resolved Markdown before creating or updating records.
// Omitted bodies preserve existing content, even after an invalid file edit.
export function resolveMarkdownSource(
  inline: string | undefined,
  file: string | undefined,
  field: 'body' | 'content',
): string | undefined {
  const markdown = readMarkdownSource(inline, file, field);
  if (markdown !== undefined) {
    const {errors} = parseRegions(markdown.trim());
    if (errors.length) throw new Error(errors.join('\n'));
  }
  return markdown;
}

// File inputs are Markdown payloads, resolved before callers make any writes.
// Undefined preserves omission; an empty string or file supplies empty content.
export function readMarkdownSource(
  inline: string | undefined,
  file: string | undefined,
  field: 'body' | 'content',
): string | undefined {
  const fileField = `${field}_file`;
  if (inline !== undefined && file !== undefined) {
    throw new Error(`Provide either ${field} or ${fileField}, not both.`);
  }
  if (file === undefined) return inline;
  if (!isAbsolute(file)) throw new Error(`${fileField} must be an absolute path.`);

  let fd: number | undefined;
  try {
    // A FIFO must not block the tool before we can reject it as a non-file.
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) throw new Error('expected a regular file');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
  } catch (err) {
    throw new Error(`Cannot read ${fileField} "${file}": ${errorMessage(err)}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
