import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {artifactAttachmentPath, artifactHandle} from '../src/core/artifact.js';
import {toKebabCase} from '../src/core/slug.js';
import type {AutomationResult} from '../src/automation/timeline.js';
import {saveAutomationResult} from '../src/daemon/automation-result.js';
import {Store} from '../src/source/store.js';
import {sourceLifecycleFixture} from './source-lifecycle-fixture.js';

describe('saving automation results', () => {
  const now = new Date(2026, 3, 2, 9, 0);
  const projects = ['2026-04-01-alpha', '2026-04-01-beta'];
  const description = 'instance/check — 2026-04-02T09:00:00.000Z — Command failed (exit 1)';
  const files = [
    {name: 'stderr.txt', content: Buffer.from('**diagnostic**\r\n')},
    {name: 'stdout.txt', content: Buffer.from([0, 0xff, 10])},
  ];
  const body = (id?: string) => files.map(({name}) => `[${name}](${artifactHandle(id!, name)})`).join('\n');
  let root: string, store: Store, owner: ReturnType<typeof sourceLifecycleFixture>;
  const save = (overrides: Partial<AutomationResult> = {}) => owner.mutation(store, () =>
    saveAutomationResult(store, {projects, description, files, body, ...overrides}, now));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aside-result-'));
    writeFileSync(join(root, 'aside.md'), '---\nid: demo\nname: Demo\n---\n');
    const dir = join(root, 'projects', '2026');
    mkdirSync(dir, {recursive: true});
    for (const id of projects) writeFileSync(join(dir, id + '.md'), `---\nname: ${id}\ncreated: 2026-04-01T12:00\n---\n`);
    store = new Store(root);
    owner = sourceLifecycleFixture(store);
  });
  afterEach(() => {
    owner.close();
    rmSync(root, {recursive: true, force: true});
  });

  it('persists one multi-project entry and a single linked artifact with the original bytes', () => {
    const {value: entryId, result} = save();
    expect(result.changes.map(change => change.kind)).toEqual(['attachment', 'attachment', 'artifact', 'index', 'entry', 'index']);
    const reopened = new Store(root);
    try {
      expect(reopened.getArtifacts().size).toBe(1);
      const [id] = reopened.getArtifacts().keys();
      expect(reopened.getArtifact(id)?.frontMatter.name).toBe(description);
      expect(reopened.getNoteIndex()).toEqual([{id: entryId, description}]);
      expect(reopened.getEntries()).toEqual([expect.objectContaining({meta: {created: entryId, projects}, content: body(id)})]);
      for (const file of files) expect(readFileSync(artifactAttachmentPath(root, id, file.name))).toEqual(file.content);
    } finally {reopened.close();}
  });

  it('keeps simultaneous results and their files separate', () => {
    const first = save().value;
    const second = save().value;
    expect(second).not.toBe(first);
    expect(store.getArtifacts().size).toBe(2);
    expect(new Set(store.getEntries().map(entry => entry.content)).size).toBe(2);
  });

  it('refuses to replace an existing attachment outside the loaded inventory', () => {
    const dir = join(root, 'artifacts', '2026', '2026-04-02-' + toKebabCase(description));
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, 'stdout.txt'), 'original');
    expect(() => save()).toThrow(/already exists/);
    expect(readFileSync(join(dir, 'stdout.txt'), 'utf8')).toBe('original');
    expect(existsSync(join(dir, 'stderr.txt'))).toBe(false);
    expect(store.getEntries()).toEqual([]);
  });

  it('captures inline content without creating an artifact', () => {
    const content = '> [!NOTE]\n> Automation check\n\n**Result**';
    save({files: [], body: () => content});
    expect(store.getEntries()[0].content).toBe(content);
    expect(existsSync(join(root, 'artifacts'))).toBe(false);
  });

  it('leaves no artifact or entry when the entry or an attachment fails preflight', () => {
    expect(() => save({projects: [projects[0], 'missing']})).toThrow(/not found/);
    expect(() => save({body: () => '---\n```entry\n'})).toThrow(/entry preamble/);
    expect(() => save({files: [...files, {...files[0], name: '../file'}]})).toThrow(/single filename/);
    expect(existsSync(join(root, 'artifacts'))).toBe(false);
    expect(existsSync(join(root, 'notes'))).toBe(false);
  });
});
