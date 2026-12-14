import {existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {readRecurrenceHistory, recurrenceHistoryPath} from '../src/source/recurrence-history.js';
import * as recurrence from '../src/source/recurrence-history.js';
import {MutationWriteError, trackMutation} from '../src/source/mutation-result.js';
import {Store} from '../src/source/store.js';

vi.mock('node:fs', async () => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {...fs, unlinkSync: vi.fn(fs.unlinkSync)};
});

const id = '2026-01-02-test';
const entry = '2026-01-02T09:00';
const other = '2026-01-02T08:00';
const header = '---\nweek: 1\nweek_start: 2025-12-29\nweek_end: 2026-01-04\n---\n\n';
const entryBlock = (id: string) => '---\n```entry\ncreated: ' + id + '\n```\n\nBody of ' + id + '\n\n';

let root: string;
let store: Store | undefined;
function save(rel: string, content: string | Buffer): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, content);
  return path;
}

describe('record deletion persistence', () => {
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'aside-delete-source-')));
    vi.stubEnv('ASIDE_DAEMON_HOME', join(root, 'state'));
    save('aside.md', '---\nid: deletion-test\n---\n');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    store?.close();
    store = undefined;
    vi.mocked(unlinkSync).mockReset();
    vi.unstubAllEnvs();
    rmSync(root, {recursive: true, force: true});
  });

  it('deletes a weekly entry and every matching index row without changing neighbors', () => {
    const original = header + entryBlock(entry) + entryBlock(other);
    const file = save('notes/2025/2025-12-29.md', '\uFEFF' + original.replaceAll('\n', '\r\n'));
    const unrelatedRow = `# keep exact formatting\n- id: '${other}'\n  description: 'Unchanged'  # comment\n`;
    const index = save('notes/2025/index.yaml', `- id: ${entry}\n  description: Remove\n${unrelatedRow}`);
    const extra = save('notes/2026/index.yaml', `[{id: '${entry}', description: remove}, {id: '${other}', description: preserve}]\n`);
    const source = store = new Store(root, {reconcile: false});
    const {result} = trackMutation(source, () => source.deleteSavedRecord('entry', entry));
    expect(result.changes).toEqual([
      {kind: 'index', id: entry, effect: 'REMOVED', path: index},
      {kind: 'index', id: entry, effect: 'REMOVED', path: extra},
      {kind: 'entry', id: entry, effect: 'REMOVED', path: file},
    ]);
    expect(readFileSync(file, 'utf8')).toBe('\uFEFF' + (header + entryBlock(other)).replaceAll('\n', '\r\n'));
    expect(readFileSync(index, 'utf8')).toBe(unrelatedRow);
    expect(readFileSync(extra, 'utf8')).toBe(`[ {id: '${other}', description: preserve}]\n`);
    expect(source.getEntries().map(item => item.meta.created)).toEqual([other]);
    source.deleteSavedRecord('entry', other);
    expect(readFileSync(file, 'utf8')).toBe('\uFEFF' + header.replaceAll('\n', '\r\n'));
    expect(source.getEntries()).toEqual([]);
    expect(source.getNoteIndex()).toEqual([]);
  });

  it('deletes only immediate regular artifact attachments and keeps unmanaged files', () => {
    const file = save(`artifacts/2026/${id}.md`, '---\nname: Test\ncreated: 2026-01-02T09:00\n---\n\nArtifact');
    const asset = save(`artifacts/2026/${id}/file.txt`, 'managed');
    const nested = save(`artifacts/2026/${id}/nested/file.txt`, 'unmanaged');
    const hardlink = join(dirname(asset), 'copy.txt');
    const alias = join(dirname(asset), 'alias.txt');
    linkSync(asset, hardlink);
    symlinkSync(nested, alias);
    const source = store = new Store(root, {reconcile: false});
    const {result} = trackMutation(source, () => source.deleteSavedRecord('artifact', id));
    expect(result.changes).toEqual([
      {kind: 'attachment', id: `aside:/artifact/${id}/copy.txt`, effect: 'REMOVED', path: hardlink},
      {kind: 'attachment', id: `aside:/artifact/${id}/file.txt`, effect: 'REMOVED', path: asset},
      {kind: 'artifact', id, effect: 'REMOVED', path: file},
    ]);
    expect(existsSync(asset)).toBe(false);
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(nested, 'utf8')).toBe('unmanaged');
    expect(readFileSync(alias, 'utf8')).toBe('unmanaged');
    expect(source.getArtifact(id)).toBeUndefined();
  });

  it('leaves a readable record and reports completed cleanup if later deletion fails', () => {
    const file = save(`projects/2026/${id}.md`, '---\nname: Test\ncreated: 2026-01-02T09:00\n---\n\nProject');
    const index = save('projects/2026/index.yaml', `- id: ${id}\n  description: Remove\n`);
    const source = store = new Store(root, {reconcile: false});
    vi.mocked(unlinkSync).mockImplementation(path => {
      if (path === file) throw new Error('Simulated unlink failure');
    });
    let failure: unknown;
    try {trackMutation(source, () => source.deleteSavedRecord('project', id));}
    catch (error) {failure = error;}
    expect(failure).toBeInstanceOf(MutationWriteError);
    expect((failure as MutationWriteError).partialResult).toMatchObject({
      status: 'PARTIAL',
      changes: [{kind: 'index', id, effect: 'REMOVED', path: index}],
      failures: [{kind: 'project', id, path: file}],
    });
    expect(source.getProject(id)?.body).toBe('Project');
    expect(source.getProjectIndex()).toEqual([]);
    expect(existsSync(file)).toBe(true);
  });

  it('discards accepted scheduling state when deleting a recurrence template', () => {
    const file = save(`actions/2026/${id}.md`, '---\nname: Test\ncreated: 2026-01-02T09:00\nrecurrence:\n  - dtstart: 2099-01-01\n    rrule: FREQ=DAILY\n---\n');
    const source = store = new Store(root);
    const history = recurrenceHistoryPath(root, 'deletion-test');
    expect(readRecurrenceHistory(history).has(id)).toBe(true);
    const {result} = trackMutation(source, () => source.deleteSavedRecord('action', id));
    expect(result.changes).toContainEqual({kind: 'recurrenceHistory', id, effect: 'REMOVED', path: history});
    expect(readRecurrenceHistory(history).has(id)).toBe(false);
    expect(existsSync(file)).toBe(false);
    expect(source.getAction(id)).toBeUndefined();
    expect(source.getIssues().some(issue => issue.code === 'invalid_recurrence_relationship')).toBe(false);
  });

  it('keeps the action available to retry when deletion intent cannot be persisted', () => {
    const file = save(`actions/2026/${id}.md`, '---\nname: Test\ncreated: 2026-01-02T09:00\nrecurrence: []\n---\n');
    const source = store = new Store(root);
    const history = recurrenceHistoryPath(root, 'deletion-test');
    const write = vi.spyOn(recurrence, 'writeRecurrenceHistory').mockImplementationOnce(() => {
      throw Object.assign(new Error('Simulated history permission failure'), {code: 'EACCES'});
    });

    expect(() => trackMutation(source, () => source.deleteSavedRecord('action', id))).toThrow('Simulated history permission failure');
    expect(existsSync(file)).toBe(true);
    expect(readRecurrenceHistory(history).has(id)).toBe(true);
    write.mockRestore();
    expect(trackMutation(source, () => source.deleteSavedRecord('action', id)).result.status).toBe('SUCCEEDED');
    expect(existsSync(file)).toBe(false);
  });

  it('recovers committed removal after recurrence-history finalization fails', () => {
    const relativePath = `actions/2026/${id}.md`;
    const file = save(relativePath, '---\nname: Test\ncreated: 2026-01-02T09:00\nrecurrence: []\n---\n');
    const source = store = new Store(root);
    const history = recurrenceHistoryPath(root, 'deletion-test');
    const persistHistory = recurrence.writeRecurrenceHistory;
    const write = vi.spyOn(recurrence, 'writeRecurrenceHistory').mockImplementation((path, schedules, pending) => {
      if (!schedules.has(id)) throw new Error('Simulated finalization failure');
      persistHistory(path, schedules, pending);
    });

    try {trackMutation(source, () => source.deleteSavedRecord('action', id)); throw new Error('Expected deletion failure');}
    catch (error) {
      expect(error).toBeInstanceOf(MutationWriteError);
      expect((error as MutationWriteError).partialResult).toMatchObject({
        status: 'PARTIAL', changes: [{kind: 'action', id, path: file, effect: 'REMOVED'}],
        failures: [{kind: 'recurrenceHistory', id, path: history, message: 'Simulated finalization failure'}],
      });
    }
    expect(existsSync(file)).toBe(false);
    expect(recurrence.readRecurrenceHistoryState(history).pendingDeletions.get(id)).toBe(relativePath);
    write.mockRestore();
    source.close();
    store = new Store(root);
    expect(readRecurrenceHistory(history).has(id)).toBe(false);
    expect(recurrence.readRecurrenceHistoryState(history).pendingDeletions.size).toBe(0);
    expect(store.getIssues().some(issue => issue.code === 'invalid_recurrence_relationship')).toBe(false);
  });

  it('keeps the accepted baseline when a restart finds the prepared action still present', () => {
    const relativePath = `actions/2026/${id}.md`;
    const authored = '---\nname: Test\ncreated: 2026-01-02T09:00\nrecurrence:\n  - dtstart: 2020-01-01\n    rrule: FREQ=YEARLY\n---\n';
    const file = save(relativePath, authored);
    const source = new Store(root);
    const history = recurrenceHistoryPath(root, 'deletion-test');
    const schedules = readRecurrenceHistory(history);
    source.close();
    recurrence.writeRecurrenceHistory(history, schedules, new Map([[id, relativePath]]));
    writeFileSync(file, authored.replace('YEARLY', 'DAILY'));

    store = new Store(root);
    expect(existsSync(file)).toBe(true);
    expect(recurrence.readRecurrenceHistoryState(history)).toEqual({schedules, pendingDeletions: new Map()});
    expect(store.getIssues()).toContainEqual(expect.objectContaining({code: 'recurrence_history_changed'}));
  });

  it('reports identities that would hide records in detached and refreshed snapshots', () => {
    const named = '---\nname: Test\ncreated: 2026-01-02T09:00\n---\n';
    save(`projects/2025/${id}.md`, named);
    save(`projects/2026/${id}.md`, named);
    save('notes/2025/2025-12-29.md', header + entryBlock(entry));
    save('notes/2026/2025-12-29.md', header + entryBlock(other));
    const source = store = new Store(root, {reconcile: false});
    const duplicates = () => source.getIssues().filter(issue => issue.code === 'duplicate_record_id');
    expect(duplicates().map(issue => issue.file)).toEqual(['notes/2026/2025-12-29.md', `projects/2026/${id}.md`]);

    save('notes/2026/2025-12-29.md', header + entryBlock(entry));
    source.refreshDeletionSnapshot();
    expect(duplicates().map(issue => issue.message)).toContainEqual(expect.stringContaining(`Entry ID "${entry}"`));
  });

  it('reports malformed UTF-8 in an unrelated record or the manifest during deletion observation', () => {
    const otherFile = `projects/2026/${id}.md`;
    const invalid = (prefix: string) => Buffer.concat([Buffer.from(prefix), Buffer.from([0xff])]);
    save(otherFile, invalid('---\nname: Test\ncreated: 2026-01-02T09:00\n---\n\nBody\n'));
    const passive = new Store(root, {reconcile: false, strictUtf8: true});
    try {
      expect(passive.getSourceHealth()).toMatchObject({complete: false, issue: {code: 'read_error', file: otherFile}});
    } finally {passive.close();}

    const source = store = new Store(root, {reconcile: false});
    expect(source.getSourceHealth().complete).toBe(true);
    save('aside.md', invalid('---\nid: deletion-test\n---\n\nInstructions\n'));
    source.refreshDeletionSnapshot();
    expect(source.getSourceHealth()).toMatchObject({complete: false, issue: {code: 'read_error', file: 'aside.md'}});
  });
});
