import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parse} from 'yaml';
import {
  extractEntryBlocks, parseActionFile, parseArtifactFile, parseEntryBlock,
  parseInstanceRecord, parseProjectFile, parseWeeklyFile,
} from '../src/core/parser.js';
import {AUTOMATION_DEFAULT_TIMEOUT} from '../src/core/system-config.js';
import {validate} from '../src/core/validator.js';
import {createArtifact, handleUpdateArtifact} from '../src/mcp/tools/artifact.js';
import {handleCapture} from '../src/mcp/tools/capture.js';
import {serializeEntryMetadata} from '../src/mcp/tools/entry-file.js';
import {handleUpdateInstance} from '../src/mcp/tools/instance.js';
import {handleUpdateAction, handleUpdateEntry, handleUpdateProject} from '../src/mcp/tools/update.js';
import {init} from '../src/source/bootstrap.js';
import {serializeAction, serializeArtifact, serializeProject} from '../src/source/serialize.js';
import {Store} from '../src/source/store.js';

const created = '2026-05-05T14:00';
const now = new Date(2026, 4, 5, 14);

describe('canonical record serialization', () => {
  it('converges on one entry representation for equivalent YAML spellings', () => {
    const expected = {created, projects: ['first, project', 'true', 'a```b']};
    const canonical = 'created: 2026-05-05T14:00\nprojects: ["first, project", "true", "a```b"]\n';
    for (const projects of [
      'projects: ["first, project", "true", "a```b"]',
      'projects: [\n  "first, project", "true", "a```b"\n]',
      '"projects":\n- first, project\n- "true"\n- a```b',
    ]) {
      const result = parseEntryBlock('created: ' + created + '\n' + projects + '\nactions: []');
      expect(result).toEqual({value: expected, issues: []});
      expect(serializeEntryMetadata(result.value.created, result.value.projects!, result.value.actions ?? [])).toBe(canonical);
    }
    expect(parseEntryBlock(canonical)).toEqual({value: expected, issues: []});
  });

  it('converges flow and indentless project links and omits an empty automation map', () => {
    const flow = 'related_projects: [{description: "B, C", project: "2026-05-05-peer"}]';
    const block = 'related_projects:\n- project: 2026-05-05-peer\n  description: B, C\nautomations: {}';
    const print = (metadata: string) => {
      const record = parseProjectFile('---\nname: "true"\ncreated: ' + created + '\n' + metadata + '\n---\n\nBody.\n');
      expect(record.issues).toEqual([]);
      return serializeProject(record.value.frontMatter, record.value.body);
    };
    const canonical = print(flow);
    expect(print(block)).toBe(canonical);
    const result = parseProjectFile(canonical);
    expect(result.value.frontMatter).toEqual({
      name: 'true', created, related_projects: [{project: '2026-05-05-peer', description: 'B, C'}],
    });
    expect(serializeProject(result.value.frontMatter, result.value.body)).toBe(canonical);
  });

  it('converges on one action recurrence representation and retains dormant templates', () => {
    const print = (schedule: string) => {
      const result = parseActionFile('---\nname: Template\ncreated: ' + created + '\n' + schedule + '\n---\n');
      expect(result.issues).toEqual([]);
      return serializeAction(result.value.frontMatter, result.value.body);
    };
    const flow = 'recurrence: [{rrule: "FREQ=WEEKLY;BYDAY=MO,FR", dtstart: "2099-01-02"}]';
    const block = 'recurrence:\n  - dtstart: 2099-01-02\n    rrule: FREQ=WEEKLY;BYDAY=MO,FR';
    const canonical = print(flow);
    expect(print(block)).toBe(canonical);
    const saved = parseActionFile(canonical);
    expect(serializeAction(saved.value.frontMatter, saved.value.body)).toBe(canonical);
    expect(print('recurrence: []')).toContain('recurrence: []');
    expect(print('')).not.toContain('recurrence:');
  });
});

describe('canonical record writes', () => {
  let dir: string;
  let store: Store;
  const read = (file: string) => readFileSync(file, 'utf8');
  beforeEach(() => {
    dir = mkdtempSync('/tmp/aside-canonical-');
    init(dir, {name: 'true', description: 'First line\nSecond: # literal', body: 'Instructions.'});
    store = new Store(dir);
  });
  afterEach(() => { store.close(); rmSync(dir, {recursive: true, force: true}); });

  it('saves one comma-bearing attachment as one file, including on reload and reconciliation', () => {
    const source = join(dir, 'import.bin');
    writeFileSync(source, 'file contents');
    const filename = 'report, draft.pdf';
    const {id} = createArtifact(store, {name: 'Report', description: 'Draft', files: [{source, filename}]}, now);
    const file = store.getArtifactFile(id)!;
    const before = read(file);
    const saved = parseArtifactFile(before);
    expect(saved).toEqual({value: {frontMatter: {name: 'Report', created, attachments: [filename]}, body: ''}, issues: []});
    expect(before).toContain('attachments: ["report, draft.pdf"]');
    expect(serializeArtifact(saved.value.frontMatter, saved.value.body)).toBe(before);
    expect(validate(dir).checks.filter(check => !check.passed)).toEqual([]);
    store.rebuild();
    expect(read(file)).toBe(before);

    const name = 'true: # display label';
    handleUpdateArtifact(store, {id, name});
    const renamed = read(file);
    expect(renamed).toBe(serializeArtifact({...saved.value.frontMatter, name}, ''));
    const added = '# extra,[1].txt';
    writeFileSync(join(dir, 'artifacts', '2026', id, added), 'added externally');
    store.refreshArtifactAttachments(id);
    const reconciled = read(file);
    const result = parseArtifactFile(reconciled);
    expect(result.issues).toEqual([]);
    expect(result.value.frontMatter.attachments).toEqual([added, filename]);
    expect(serializeArtifact(result.value.frontMatter, result.value.body)).toBe(reconciled);
    handleUpdateArtifact(store, {id, remove_files: [added]});
    expect(read(file)).toBe(renamed);
  });

  it('preserves explicit action and automation defaults and omits inherited settings', () => {
    const inherited = {name: 'Inherited', description: 'Inherited', scheduled: '2026-05-06T14:00'};
    const pinned = {...inherited, name: 'Pinned', duration: 'PT30M'};
    const job = {timeout: AUTOMATION_DEFAULT_TIMEOUT, overlap: 'latest', enabled: true,
      run: {args: ['', 'true', 'A, B', 'a\tb'], script: './run # script'},
      schedule: {at: '2099-01-01T00:00:00Z'}};
    const {createdActionIds: [inheritedId, pinnedId, dormantId, recurringId], createdProjectIds: [projectId]} = handleCapture(store, {
      description: 'Explicit settings', content: 'Context.',
      actions: [
        inherited, pinned, {name: 'Dormant', description: 'Template', recurrence: []},
        {name: 'Recurring', description: 'Template', recurrence: [{rrule: 'FREQ=DAILY', dtstart: '2099-01-01'}]},
      ],
      projects: [{name: 'Weekly', description: 'Project', automations: {pinned: job}}],
    }, now);
    const inheritedFile = store.getActionFile(inheritedId)!;
    const pinnedFile = store.getActionFile(pinnedId)!;
    const dormantFile = store.getActionFile(dormantId)!;
    const pinnedBytes = read(pinnedFile);
    expect(read(inheritedFile)).not.toContain('duration:');
    expect(parseActionFile(pinnedBytes).value.frontMatter.duration).toBe('PT30M');
    expect(parseActionFile(read(dormantFile)).value.frontMatter.recurrence).toEqual([]);
    for (const file of [inheritedFile, pinnedFile, dormantFile, store.getActionFile(recurringId)!]) {
      const raw = read(file);
      const result = parseActionFile(raw);
      expect(result.issues).toEqual([]);
      expect(serializeAction(result.value.frontMatter, result.value.body)).toBe(raw);
    }
    handleUpdateAction(store, {id: pinnedId, duration: null});
    expect(read(pinnedFile)).not.toContain('duration:');
    handleUpdateAction(store, {id: pinnedId, duration: 'PT30M'});
    expect(parseActionFile(read(pinnedFile)).value.frontMatter.duration).toBe('PT30M');

    const file = store.getProjectFile(projectId)!;
    const bytes = read(file);
    const result = parseProjectFile(bytes);
    expect(result.issues).toEqual([]);
    expect(result.value.frontMatter.automations).toEqual({pinned: job});
    expect(serializeProject(result.value.frontMatter, result.value.body)).toBe(bytes);
    handleUpdateProject(store, {id: projectId, automationEdits: {patch: {pinned: {timeout: null, overlap: null, enabled: null}}}});
    expect(parseProjectFile(read(file)).value.frontMatter.automations).toEqual({pinned: {schedule: job.schedule, run: job.run}});
  });

  it('keeps canonical field order when adding a schedule to an action with a deadline', () => {
    const {createdActionIds: [id]} = handleCapture(store, {
      content: 'Context.', description: 'Context',
      actions: [{name: 'Due', description: 'Action', deadline: '2026-05-07'}],
    }, now);
    const file = store.getActionFile(id)!;
    handleUpdateAction(store, {id, scheduled: '2026-05-06T14:00', duration: 'PT30M'});
    const bytes = read(file);
    const result = parseActionFile(bytes);
    expect(result.issues).toEqual([]);
    expect(serializeAction(result.value.frontMatter, result.value.body)).toBe(bytes);
  });

  it('distinguishes an inherited prefix, a pinned default, and an empty prefix', () => {
    const file = join(dir, 'aside.md');
    const createdBytes = read(file);
    const result = parseInstanceRecord(createdBytes);
    expect(result.value).toMatchObject({manifest: {name: 'true', description: 'First line\nSecond: # literal'}, body: 'Instructions.'});
    handleUpdateInstance(store, {name: result.value.manifest.name, description: result.value.manifest.description});
    expect(read(file)).toBe(createdBytes);
    handleUpdateInstance(store, {doneEventTitlePrefix: '✓ ', scheduledEventTitlePrefix: ''});
    const explicit = read(file);
    expect(parseInstanceRecord(explicit).value.manifest.config).toEqual({doneEventTitlePrefix: '✓ ', scheduledEventTitlePrefix: ''});
    handleUpdateInstance(store, {doneEventTitlePrefix: '✓ ', scheduledEventTitlePrefix: ''});
    expect(read(file)).toBe(explicit);
    handleUpdateInstance(store, {doneEventTitlePrefix: null, scheduledEventTitlePrefix: null});
    expect(read(file)).toBe(createdBytes);
  });

  it('retains a custom tag when clearing the last managed setting in its mapping', () => {
    const file = join(dir, 'aside.md');
    writeFileSync(file, read(file).replace('\n---\n', '\nconfig: !extension {doneEventTitlePrefix: "Done "}\n---\n'));
    store.rebuild();
    handleUpdateInstance(store, {doneEventTitlePrefix: null});
    const saved = read(file);
    expect(saved).toContain('config: !extension {}');
    expect(parseInstanceRecord(saved).value.manifest.config).toBeUndefined();
  });

  it('patches a pre-existing entry without rewriting neighbours or losing custom values', () => {
    const {entryId, createdProjectIds: [project]} = handleCapture(store, {
      content: 'Old.', description: 'Old', projects: [{name: 'Target', description: 'Target'}],
    }, now);
    const file = store.getEntryFile(entryId)!;
    const first = read(file);
    const extension = '"custom": &value {text: "inline ``` ticks", empty: null}\ncopy: *value\n';
    const yaml = extractEntryBlocks(first)[0];
    const withCustom = first.replace(yaml, yaml + extension);
    const fixture = withCustom.replace('Old.\n', '    indented neighbour  \n\n\n').replaceAll('\n', '\r\n');
    writeFileSync(file, fixture);
    const neighbour = fixture.slice(fixture.indexOf('---\r\n```entry'));
    const content = 'First Markdown line.\nSecond Markdown line.';
    const {entryId: target} = handleCapture(store, {content, description: 'Target'}, new Date(2026, 4, 5, 15));
    expect(read(file).endsWith(neighbour)).toBe(true);
    expect(parseWeeklyFile(read(file), '2026-05-04.md').value.entries[0].content).toBe(content);
    const start = 'created: ' + target + '\r\n';
    writeFileSync(file, read(file).replace(start, start + extension.replaceAll('\n', '\r\n')));
    store.rebuild();
    handleUpdateEntry(store, {id: target, projects: [project], content: 'Revised.'});
    const amended = read(file);
    expect(amended.endsWith(neighbour)).toBe(true);
    const targetYaml = extractEntryBlocks(amended)[0];
    const custom = {text: 'inline ``` ticks', empty: null};
    expect(parse(targetYaml)).toMatchObject({custom, copy: custom});
    expect(parseWeeklyFile(amended, '2026-05-04.md').value.entries[0]).toMatchObject({meta: {projects: [project]}, content: 'Revised.'});
    handleUpdateEntry(store, {id: target, projects: [project], content: 'Revised.'});
    expect(read(file)).toBe(amended);
    expect(validate(dir).checks.filter(check => !check.passed)).toEqual([]);
  });
});
