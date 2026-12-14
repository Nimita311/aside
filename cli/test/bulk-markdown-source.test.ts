import {afterEach, describe, expect, it, vi} from 'vitest';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {Store} from '../src/source/store.js';
import {recordMutationChange, trackMutation} from '../src/source/mutation-result.js';
import {recurrenceHistoryPath} from '../src/source/recurrence-history.js';

let root: string;
let store: Store | undefined;
afterEach(() => {
  store?.close();
  store = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (root) rmSync(root, {recursive: true, force: true});
});

const entry = '2024-01-17T15:00';
const neighbor = '2024-01-17T14:00';
const project = '2024-01-17-project';
const notePath = 'notes/2024/2024-01-15.md';
const projectPath = `projects/2024/${project}.md`;
const weeklyHeader = '---\nweek: 3\nweek_start: 2024-01-15\nweek_end: 2024-01-21\n---\n';
const entryBlock = (id: string, body: string) => `---\n\`\`\`entry\ncreated: ${id}\ncustom: original # keep\n\`\`\`\n${body}`;
const named = '---\nname: Project # keep\ncreated: 2024-01-17T13:00\n---\n';

function save(relative: string, contents: string | Buffer): string {
  const path = join(root, relative);
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, contents);
  return path;
}

function fixture(): Store {
  root = mkdtempSync(join(tmpdir(), 'aside-bulk-source-'));
  save('aside.md', '---\nid: bulk-markdown-test\n---\n');
  save(notePath, weeklyHeader + entryBlock(entry, '\nOriginal body.  \n\n') + entryBlock(neighbor, '\nOriginal body.\n'));
  save(projectPath, named + '\nOriginal body.\n');
  return store = new Store(root);
}

describe('bulk Markdown source owner', () => {
  it('blocks edits that would leave duplicate regions', () => {
    const source = fixture();
    const edit = {kind: 'project' as const, id: project, path: join(root, projectPath), text: 'Original body.',
      replacement: '<div data-region="status">First</div>\n\n<h2 data-region="status">Second</h2>'};
    expect(source.previewMarkdownBodyEdits([edit]).blockers).toEqual([expect.stringContaining('Duplicate region ID')]);
  });

  it('fills an empty entry without consuming the next preamble or altering CRLF metadata', () => {
    const source = fixture();
    const original = '\uFEFF' + (weeklyHeader + entryBlock(entry, '') + entryBlock(neighbor, '\nOriginal body.  \n')).replaceAll('\n', '\r\n');
    const path = save(notePath, original);
    source.rebuild();
    const edit = {kind: 'entry' as const, id: entry, path, text: '', replacement: 'First body.'};
    const {versions, blockers} = source.previewMarkdownBodyEdits([edit]);
    expect(blockers).toEqual([]);

    const {result} = trackMutation(source, () => source.replaceMarkdownBodies([{...edit, version: versions.get(path)!}]));

    expect(result.changes).toEqual([{kind: 'entry', id: entry, path, fields: ['content'], effect: 'UPDATED'}]);
    expect(readFileSync(path, 'utf8')).toBe(original.replace('```\r\n---\r\n', '```\r\nFirst body.\r\n---\r\n'));
    expect(source.getEntries().map(record => record.content)).toEqual(['First body.', 'Original body.']);
  });

  it('rejects a replacement containing an entry preamble before changing another file', () => {
    const source = fixture();
    const first = {kind: 'project' as const, id: project, path: join(root, projectPath), text: 'Original body.', replacement: 'Never written'};
    const second = {kind: 'entry' as const, id: entry, path: join(root, notePath), text: 'Original body.', replacement: 'New body'};
    const {versions, blockers} = source.previewMarkdownBodyEdits([first, second]);
    expect(blockers).toEqual([]);
    expect(() => source.replaceMarkdownBodies([
      {...first, version: versions.get(first.path)!},
      {...second, version: versions.get(second.path)!, replacement: 'New body\n---\n```entry\ncreated: 2024-01-17T16:00\n```\nPhantom entry'},
    ])).toThrow(/changes Markdown record boundaries/);
    expect(readFileSync(first.path, 'utf8')).toBe(named + '\nOriginal body.\n');
  });

  it('allows a would-be entry preamble when preserved indentation makes it ordinary body text', () => {
    const source = fixture();
    const original = weeklyHeader + entryBlock(entry, '\n  Original body.\n');
    const path = save(notePath, original);
    source.rebuild();
    const replacement = '---\n```entry\ncreated: 2024-01-17T16:00\n```\nExample';
    const edit = {kind: 'entry' as const, id: entry, path, text: 'Original body.', replacement};
    const {versions, blockers} = source.previewMarkdownBodyEdits([edit]);
    expect(blockers).toEqual([]);
    source.replaceMarkdownBodies([{...edit, version: versions.get(path)!}]);
    expect(readFileSync(path, 'utf8')).toBe(original.replace(edit.text, replacement));
    expect(source.getEntries().map(record => record.content)).toEqual([replacement]);
  });

  it('detects a newly added candidate before the watcher publishes it', () => {
    const source = fixture();
    expect(() => source.assertMarkdownSourceCurrent()).not.toThrow();
    save('projects/2024/2024-01-17-added.md', named + '\nOriginal body.\n');
    expect(() => source.assertMarkdownSourceCurrent()).toThrow(/source changed/);
    expect(source.getProjects().size).toBe(1);
  });

  it('checks the last indexed description when duplicate rows exist', () => {
    const source = fixture();
    const index = 'projects/2024/index.yaml';
    const descriptions = `- id: ${project}\n  description: first\n- id: ${project}\n  description: last\n`;
    save(index, descriptions);
    source.rebuild();
    expect(() => source.assertMarkdownSourceCurrent()).not.toThrow();
    save(index, descriptions.replace('last', 'changed'));
    expect(() => source.assertMarkdownSourceCurrent()).toThrow(/source changed/);
  });

  it('loads and guards normalized attachments without reconciling a cold snapshot', () => {
    root = mkdtempSync(join(tmpdir(), 'aside-bulk-source-'));
    vi.stubEnv('ASIDE_DAEMON_HOME', join(root, 'state'));
    save('aside.md', '---\nid: bulk-markdown-test\n---\n');
    const artifact = '2024-01-17-artifact';
    const raw = named + '\nArtifact Markdown.\n';
    const path = save(`artifacts/2024/${artifact}.md`, raw);
    save(`artifacts/2024/${artifact}/old.txt`, 'sample');
    save('actions/2024/2024-01-17-template.md',
      '---\nname: Template\ncreated: 2024-01-17T13:00\nrecurrence:\n  - dtstart: 2099-01-01\n    rrule: FREQ=DAILY\n---\n');
    const history = recurrenceHistoryPath(root, 'bulk-markdown-test');

    const source = store = new Store(root, {reconcile: false});
    expect(source.getArtifacts().get(artifact)?.frontMatter.attachments).toEqual(['old.txt']);
    expect(readFileSync(path, 'utf8')).toBe(raw);
    expect(existsSync(history)).toBe(false);
    expect(() => source.assertMarkdownSourceCurrent()).not.toThrow();

    save(`artifacts/2024/${artifact}/new.txt`, 'sample');
    expect(() => source.assertMarkdownSourceCurrent()).toThrow(/source changed/);
    expect(readFileSync(path, 'utf8')).toBe(raw);

    source.rebuild();
    expect(readFileSync(path, 'utf8')).toContain('attachments:');
    expect(existsSync(history)).toBe(true);
  });

  it('keeps confirmed changes and stops later renames if the instance ID changes', () => {
    const source = fixture();
    const first = {kind: 'project' as const, id: project, path: join(root, projectPath), text: 'Original body.', replacement: 'First body.'};
    const second = {kind: 'entry' as const, id: entry, path: join(root, notePath), text: 'Original body.', replacement: 'Second body.'};
    const {versions, blockers} = source.previewMarkdownBodyEdits([first, second]);
    expect(blockers).toEqual([]);
    const assertIdentity = source.assertSourceIdentity.bind(source);
    vi.spyOn(source, 'assertSourceIdentity').mockImplementation(id => {
      if (readFileSync(first.path, 'utf8').includes(first.replacement)) save('aside.md', '---\nid: replaced-instance\n---\n');
      assertIdentity(id);
    });

    const edits = [first, second].map(edit => ({...edit, version: versions.get(edit.path)!}));
    expect(() => trackMutation(source, () => source.replaceMarkdownBodies(edits))).toThrow(expect.objectContaining({
      message: expect.stringContaining('Instance identity changed'),
      partialResult: expect.objectContaining({
        status: 'PARTIAL', changes: [{kind: 'project', id: project, path: first.path, fields: ['body'], effect: 'UPDATED'}],
      }),
    }));
    expect(readFileSync(first.path, 'utf8')).toContain(first.replacement);
    expect(readFileSync(second.path, 'utf8')).not.toContain(second.replacement);
    expect(source.getProjects().get(project)?.body).toBe(first.replacement);
  });

  it('rejects invalid UTF-8 instead of normalizing bytes outside the replacement', () => {
    const source = fixture();
    const path = save(projectPath, Buffer.concat([Buffer.from(named + '\nOriginal body.\n'), Buffer.from([0xff])]));
    const {blockers} = source.previewMarkdownBodyEdits([
      {kind: 'project', id: project, path, text: 'Original body.', replacement: 'New body.'},
    ]);
    expect(blockers).toEqual([expect.stringMatching(/utf-?8/i)]);
  });

  it('merges duplicate receipt fields while preserving distinct paths and emission order', () => {
    const owner = {};
    const original = {kind: 'entry', id: entry, effect: 'UPDATED'} as const;
    const path = `/instance/${notePath}`;
    const {result} = trackMutation(owner, () => {
      recordMutationChange(owner, {...original, fields: ['content']});
      recordMutationChange(owner, {...original, path, fields: ['content']});
      recordMutationChange(owner, {...original, fields: ['content', 'projects']});
    });
    expect(result.changes).toEqual([
      {...original, fields: ['content', 'projects']},
      {...original, path, fields: ['content']},
    ]);
  });
});
