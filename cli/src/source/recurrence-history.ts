import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { daemonPaths } from '../daemon/paths.js';
import { assertRecurrence, type RecurrenceSchedule } from '../core/recurrence.js';
import { canonicalPath } from '../core/worktree.js';
import { writeFileCrashSafe } from '../storage/atomic-file.js';

// Accepted schedules are daemon metadata, independent of instance records and
// .aside launch configuration. Checkouts with the same instance ID keep separate
// baselines; a symlink to a checkout shares its baseline.
export function recurrenceHistoryPath(dataDir: string, instanceId: string): string {
  const key = createHash('sha256').update(canonicalPath(dataDir) + '\0' + instanceId).digest('hex');
  return join(daemonPaths().state, 'recurrence-history', key + '.json');
}

export interface RecurrenceHistoryState {
  schedules: Map<string, RecurrenceSchedule[]>;
  pendingDeletions: Map<string, string>;
}

export function readRecurrenceHistoryState(file: string): RecurrenceHistoryState {
  const schedules: RecurrenceHistoryState['schedules'] = new Map();
  const pendingDeletions: RecurrenceHistoryState['pendingDeletions'] = new Map();
  let text: string;
  try { text = readFileSync(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {schedules, pendingDeletions};
    throw error;
  }
  const value = JSON.parse(text);
  if (!value || value.version !== 1 || !Array.isArray(value.schedules)) throw new Error('Invalid recurrence history state.');
  for (const entry of value.schedules) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !entry[0] || schedules.has(entry[0])) throw new Error('Invalid recurrence history state.');
    schedules.set(entry[0], assertRecurrence(entry[1]));
  }
  const pending = value.pendingDeletions === undefined ? [] : value.pendingDeletions;
  if (!Array.isArray(pending)) throw new Error('Invalid recurrence deletion state.');
  for (const entry of pending) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string'
      || !schedules.has(entry[0]) || pendingDeletions.has(entry[0])
      || !/^actions\/\d{4}\/[^/\\\0]+\.md$/.test(entry[1]) || entry[1].split('/')[2] !== `${entry[0]}.md`) {
      throw new Error('Invalid recurrence deletion state.');
    }
    pendingDeletions.set(entry[0], entry[1]);
  }
  return {schedules, pendingDeletions};
}

export function readRecurrenceHistory(file: string): Map<string, RecurrenceSchedule[]> {
  return readRecurrenceHistoryState(file).schedules;
}

export function writeRecurrenceHistory(file: string, schedules: Map<string, RecurrenceSchedule[]>, pendingDeletions?: ReadonlyMap<string, string>): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const pending = pendingDeletions?.size ? {pendingDeletions: [...pendingDeletions]} : {};
  writeFileCrashSafe(file, JSON.stringify({version: 1, schedules: [...schedules], ...pending}) + '\n');
}
