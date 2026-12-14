import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { artifactContentFilename, artifactRecordPath, listArtifactAttachments } from '../core/artifact.js';
import { contentAttachmentPath } from '../core/content-attachment.js';
import { errorMessage } from '../core/error.js';
import { readInstanceRecordResult } from '../core/instance.js';
import { assertManagedPath, readManagedText } from '../core/managed-path.js';
import { parseArtifactFile } from '../core/parser.js';
import { AUTOMATION_PROMPT_MAX_BYTES } from '../core/system-config.js';
import type { Artifact } from '../core/types.js';

function readTextFile(path: string, importing: boolean): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (importing ? 0 : constants.O_NOFOLLOW));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > AUTOMATION_PROMPT_MAX_BYTES) throw new Error(`Prompt attachment must be a regular UTF-8 file of at most ${AUTOMATION_PROMPT_MAX_BYTES} bytes.`);
    return new TextDecoder('utf8', {fatal: true}).decode(readFileSync(fd));
  } finally {closeSync(fd);}
}

// Authoring uses the published artifact or the pending import. Dispatch uses
// the same rules for the primary content of the current saved record.
export function readPromptContent(root: string, id: string, artifact: Artifact, importPath?: string): string {
  const filename = artifactContentFilename(artifact);
  const content = importPath ? readTextFile(importPath, true)
    : filename === undefined ? artifact.body : readTextFile(contentAttachmentPath(root, id, filename), false);
  if (!content.trim()) throw new Error(`Prompt artifact "${id}" has empty primary content. Add instructions to its body or its single primary text attachment.`);
  if (Buffer.byteLength(content) > AUTOMATION_PROMPT_MAX_BYTES) throw new Error(`Prompt artifact "${id}" exceeds the ${AUTOMATION_PROMPT_MAX_BYTES}-byte prompt limit.`);
  return content;
}

// A scheduled job can outlive edits to its instructions. Check the owner and
// read just this artifact at the point of use, independently of the process cwd.
export function readLaunchInstructions(root: string, instance: string, id: string): string {
  const owner = readInstanceRecordResult(root, {strictUtf8: true});
  if (owner.value.manifest.id !== instance || owner.issues.some(issue => issue.code === 'invalid_yaml')) {
    throw new Error('Cannot verify the owning instance identity at launch.');
  }
  try {
    const record = parseArtifactFile(readManagedText(root, artifactRecordPath(id), {strictUtf8: true}));
    // The store also indexes misplaced records. A duplicate in another year
    // would make the source URL ambiguous even if the canonical file is valid.
    const directory = assertManagedPath(root, 'artifacts', 'directory');
    for (const year of readdirSync(directory, {withFileTypes: true})) {
      if (!year.isDirectory() || !/^\d{4}$/.test(year.name) || year.name === id.slice(0, 4)) continue;
      if (lstatSync(join(directory, year.name, id + '.md'), {throwIfNoEntry: false})?.isFile()) {
        throw new Error('Duplicate artifact ID across year directories.');
      }
    }
    const issue = record.issues.find(issue => issue.severity === 'error');
    if (issue) throw new Error(issue.message);
    if (!record.value.body) record.value.frontMatter.attachments = listArtifactAttachments(root, id);
    return readPromptContent(root, id, record.value);
  } catch (error) {
    throw new Error(`Cannot load instructions from artifact "${id}": ${errorMessage(error)}`);
  }
}
