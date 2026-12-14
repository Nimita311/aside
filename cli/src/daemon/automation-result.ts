import type {AutomationResult} from '../automation/timeline.js';
import {randomUUID} from 'node:crypto';
import {formatDate} from '../core/date.js';
import {toKebabCase} from '../core/slug.js';
import {prepareCreateArtifact} from '../mcp/tools/artifact.js';
import {handleCapture} from '../mcp/tools/capture.js';
import {artifactSnapshot} from '../source/artifact-source.js';
import {beforeMutationWrite} from '../source/mutation-result.js';
import type {Store} from '../source/store.js';

/** Called inside the daemon's synchronous instance mutation. */
export function saveAutomationResult(store: Store, result: AutomationResult, now = new Date()): string {
  const {projects, description, files} = result;
  if (!projects.length) throw new Error('Automation results require a destination project.');
  const artifact = files.length ? prepareCreateArtifact(store, {
    // Prefix the disambiguator so the slug byte limit cannot truncate it.
    name: store.getArtifact(`${formatDate(now)}-${toKebabCase(description)}`)
      ? `${randomUUID().slice(0, 8)} ${description}` : description,
    description,
    files: files.map(({name, content}) => artifactSnapshot(name, content)),
  }, now) : undefined;
  const content = result.body(artifact?.id);
  if (!content.trim()) throw new Error('Automation result entry is empty.');

  // Capture checks the entry, projects and weekly file before the first write.
  // Only then can the linked artifact commit, under the same mutation journal.
  const release = artifact && beforeMutationWrite(store, artifact.commit);
  try {
    return handleCapture(store, {projects, description, content}, now).entryId;
  } finally {release?.();}
}
