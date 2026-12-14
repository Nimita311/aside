import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { artifactHandle } from '../core/artifact-reference.js';
import { automationName } from '../core/automation.js';
import { assertManagedPath } from '../core/managed-path.js';
import { ENTRY_PREAMBLE } from '../core/parser.js';
import { AUTOMATION_OUTPUT_MAX_BYTES } from '../core/system-config.js';
import type { RunRecord } from './storage.js';

export interface AutomationResult {
  projects: string[];
  description: string;
  files: Array<{name: string; content: Buffer}>;
  body: (artifactId?: string) => string;
}

function output(directory: string, name: string): Buffer | undefined {
  try {
    const bytes = readFileSync(assertManagedPath(directory, join(directory, name), 'file'));
    if (bytes.toString('utf8').trim()) return bytes;
  } catch (error) {
    // A launch failure has no logs. Empty agent answers have no answer file.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function outcome(run: RunRecord): [string, string] {
  if (run.status === 'timed_out' || run.status === 'cancelled') {
    const timeout = run.status === 'timed_out';
    const status = timeout ? 'timed out' : 'cancelled';
    const note = timeout ? 'Aside stopped the run at its time limit.' : 'Aside cancelled the run.';
    return run.exitCode != null && run.exitCode >= 0
      ? [`${status} (exit ${run.exitCode})`, `${note} The process returned exit code ${run.exitCode}.`]
      : [status, note];
  }
  if (run.signal) return [`failed (${run.signal})`, `Aside recorded termination by ${run.signal}.`];
  if (run.exitCode != null && run.exitCode >= 0) {
    const status = run.status === 'succeeded' ? 'succeeded' : 'failed';
    return [`${status} (exit ${run.exitCode})`, `Aside recorded exit code ${run.exitCode}.`];
  }
  if (!run.pid) return ['failed to start', 'Aside could not start the process.'];
  return ['failed', 'Aside could not determine the exit code.'];
}

const limit = `${AUTOMATION_OUTPUT_MAX_BYTES / 1024 / 1024} MiB`;

/** Use the launch snapshot even if the owner has changed or removed the job. */
export function timelineResult(run: RunRecord, directory: string): AutomationResult | undefined {
  const projects = run.definition.resultProjects;
  if (!projects?.length || run.status === 'running' || run.status === 'unobserved' || run.actionId) return;
  const success = run.status === 'succeeded';
  const kind = 'model' in run.definition.run ? 'Agent' : 'Command';
  const owner = run.definedIn.startsWith('#project/') ? run.definedIn.slice('#project/'.length) : 'instance';
  const name = `${owner}/${automationName(run.key)}`.replace(/\s+/g, ' ').trim();
  const [status, observation] = outcome(run);
  const description = `${name} — ${run.occurrence} — ${kind} ${status}`;
  const files: AutomationResult['files'] = [];
  let answer: string | undefined;
  if (success && run.model && 'engine' in run.model) {
    answer = output(directory, 'answer.md')?.toString('utf8');
    if (!answer) return;
    // A one-space indent preserves a Markdown rule while keeping an example
    // entry fence from splitting the weekly record into two entries.
    answer = answer.replace(new RegExp(ENTRY_PREAMBLE.source, 'gm'), ' $&');
  } else {
    for (const stream of ['stderr', 'stdout'] as const) {
      if (success && stream === 'stderr') continue;
      const content = output(directory, stream + '.log');
      if (content) files.push({name: stream + '.txt', content});
    }
    if (success && !files.length) return;
    if (!success && run.error?.trim()) files.push({name: 'diagnostic.txt', content: Buffer.from(run.error)});
  }

  const label = name.replace(/[\\`*_{}[\]<>#|~&]/g, '\\$&');
  const title = success ? 'succeeded' : 'failed';
  let note = observation;
  if (!success && !files.length) note += ' No stdout or stderr was captured.';
  if (answer && run.truncated?.includes('answer')) note += ` Aside retained only the first ${limit} of the response.`;
  return { projects, description, files, body(artifactId) {
    const lines = [`[!${success ? 'NOTE' : 'WARNING'}]`, `**Automation ${label}** (${kind.toLowerCase()}, ${title})`, '', note];
    for (const file of files) {
      if (!artifactId) throw new Error('Automation result files need an artifact.');
      const truncated = run.truncated?.some(stream => file.name === stream + '.txt');
      lines.push('', `[${file.name}](${artifactHandle(artifactId, file.name)})` +
        (truncated ? ` — Aside retained only the first ${limit}.` : ''));
    }
    const callout = lines.map(line => line ? '> ' + line : '>').join('\n');
    return answer ? callout + '\n\n' + answer : callout;
  }};
}
