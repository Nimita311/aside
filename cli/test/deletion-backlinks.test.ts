import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {artifactHandle} from '../src/core/artifact-reference.js';
import {InstanceHost} from '../src/daemon/host.js';
import {collectDeletionBacklinks, collectManagedBacklinks} from '../src/daemon/managed-backlinks.js';
import {CalClient} from '../src/mcp/calendar/client.js';
import {InstanceRegistry} from '../src/mcp/instance-registry.js';
import {InstanceSession} from '../src/mcp/instance-session.js';
import {handleUpdateInstance} from '../src/mcp/tools/instance.js';
import type {SourceRecordKind} from '../src/source/source-health.js';
import {Store} from '../src/source/store.js';
import {lifecycleOperationsFixture} from './lifecycle-operations-fixture.js';

const entry = '2026-07-17T15:30';
const project = '2026-07-17-project';
const action = '2026-07-17-action';
const artifact = '2026-07-17-artifact';

describe('managed backlinks for record deletion', () => {
  let root: string, store: Store | undefined;
  beforeEach(() => {root = mkdtempSync(join(tmpdir(), 'aside-deletion-backlinks-'));});
  afterEach(() => {
    store?.close();
    store = undefined;
    rmSync(root, {recursive: true, force: true});
  });

  function file(path: string, data: string): string {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), {recursive: true});
    writeFileSync(absolute, data);
    return absolute;
  }

  function manifest(fields = '', body = '') {
    return file('aside.md', `---\nid: review\n${fields}---\n\n${body}\n`);
  }

  function named(kind: Exclude<SourceRecordKind, 'entry'>, id: string, body = '', fields = '') {
    return file(`${kind}s/2026/${id}.md`, `---\nname: Example\ncreated: 2026-07-17T15:00\n${fields}---\n\n${body}\n`);
  }

  function weekly(body: string, fields = '') {
    return file('notes/2026/2026-07-13.md', [
      '---', 'week: 29', 'week_start: 2026-07-13', 'week_end: 2026-07-19', '---', '---', '```entry',
      `created: ${entry}`, `${fields}\`\`\``, '', body, '',
    ].join('\n'));
  }

  function check(kind: SourceRecordKind, id: string) {
    store ??= new Store(root, {reconcile: false});
    return collectDeletionBacklinks(store, kind, id, {signal: new AbortController().signal, check: () => {}});
  }

  it('queries exact targets and optionally aggregates an artifact’s attachment backlinks', () => {
    const filename = 'document.pdf';
    const handle = `aside:/artifact/${artifact}`;
    manifest('', `See ${handle}.`);
    named('artifact', artifact, `See ${handle}/${filename}.`);
    file(`artifacts/2026/${artifact}/${filename}`, 'Attachment content');
    store = new Store(root, {reconcile: false});
    const options = {signal: new AbortController().signal, check: () => {}};
    const target = {kind: 'artifact' as const, id: artifact};

    expect(collectManagedBacklinks(store, target, options)).toMatchObject({
      found: true, backlinks: [{sourceKind: 'instance', targetHandle: handle}],
    });
    expect(collectManagedBacklinks(store, {...target, filename}, options)).toMatchObject({
      found: true, backlinks: [{sourceKind: 'artifact', targetHandle: `${handle}/${filename}`}],
    });
    expect(collectManagedBacklinks(store, target, {...options, includeAttachments: true}).backlinks).toHaveLength(2);
    expect(collectManagedBacklinks(store, {...target, filename: 'missing.pdf'}, options).found).toBe(false);
    expect(check('artifact', artifact).backlinks).toHaveLength(1);
  });

  it('resolves relative and absolute case aliases to the actual managed attachment', () => {
    const filename = 'Annual Plan.pdf';
    const alias = `ARTIFACTS/2026/${artifact.toUpperCase()}/ANNUAL%20PLAN.PDF`;
    const aliasRoot = join(dirname(root), basename(root).toUpperCase());
    manifest('', `[Absolute](${aliasRoot}/${alias})`);
    const entryFile = weekly(`[Relative](../../${alias})`);
    named('artifact', artifact);
    file(`artifacts/2026/${artifact}/${filename}`, 'Attachment content');
    store = new Store(root, {reconcile: false});
    const expectedSources = [
      ...(existsSync(join(root, decodeURIComponent(alias))) ? ['entry'] : []),
      ...(existsSync(join(aliasRoot, decodeURIComponent(alias))) ? ['instance'] : []),
    ];
    const options = {signal: new AbortController().signal, check: () => {}};
    const observed = collectManagedBacklinks(store, {kind: 'artifact', id: artifact, filename}, options);
    expect(observed.backlinks.map(ref => ref.sourceKind)).toEqual(expectedSources);
    expect(observed.backlinks.every(ref => ref.targetHandle === `aside:/artifact/${artifact}/Annual%20Plan.pdf`)).toBe(true);
    expect(check('artifact', artifact).backlinks).toEqual(observed.backlinks);
    expect(existsSync(entryFile)).toBe(true);
  });

  it.each([
    ['[Open][doc]\n\n[doc]: ../../artifacts/2026/ID/report.html', 'report.html'],
    ['<a href="../../artifacts/2026/ID/report.html">Open</a>', 'report.html'],
    ['<iframe src="../../artifacts/2026/ID/report.html"></iframe>', 'report.html'],
    [String.raw`[Open](../../artifacts/2026/ID/report\(draft\).pdf)`, 'report(draft).pdf'],
    ['<video poster="../../artifacts/2026/ID/poster.png"></video>', 'poster.png'],
    ['<video src="../../artifacts/2026/ID/report.mp4"></video>', 'report.mp4'],
  ])('blocks deletion on the rendered asset destination %s', (markdown, filename) => {
    manifest();
    const path = weekly(markdown.replaceAll('ID', artifact));
    named('artifact', artifact);
    file(`artifacts/2026/${artifact}/${filename}`, 'Attachment content');
    expect(check('artifact', artifact).backlinks).toMatchObject([
      {sourceKind: 'entry', filePath: path, targetHandle: artifactHandle(artifact, filename)},
    ]);
  });

  it('recognizes a named record mention immediately before prose punctuation', () => {
    manifest();
    const path = weekly(`See aside:/project/${project}—today.`);
    named('project', project);
    expect(check('project', project).backlinks).toMatchObject([
      {sourceKind: 'entry', filePath: path, targetHandle: `aside:/project/${project}`},
    ]);
  });

  it('collects deduplicated body handles and file links using the exact destination and excludes the deleted record', () => {
    const instanceFile = manifest('', `Open [this artifact](artifacts/2026/${artifact}.md).`);
    const entryFile = weekly(`aside:/artifact/${artifact} and aside:/artifact/${artifact}, plus [child](../../artifacts/2026/${artifact}/annual%20plan.pdf).\n\n` +
      `[Wrong year](../../artifacts/2025/${artifact}/other.pdf), \`aside:/artifact/${artifact}/example.pdf\`, and [label aside:/artifact/${artifact}/label.pdf](https://example.com).`);
    named('artifact', artifact, `Own attachment aside:/artifact/${artifact}/self.pdf`);
    file(`artifacts/2026/${artifact}/annual plan.pdf`, 'Illustrative attachment');
    file(`artifacts/2026/${artifact}/unrelated.md`, `aside:/artifact/${artifact}/another.pdf`);

    const result = check('artifact', artifact);
    expect(result.blocker).toBeUndefined();
    expect(result.backlinks).toEqual([
      {sourceKind: 'entry', handle: `aside:/entry/${entry}`, filePath: entryFile, field: 'content', targetHandle: `aside:/artifact/${artifact}`},
      {sourceKind: 'entry', handle: `aside:/entry/${entry}`, filePath: entryFile, field: 'content', targetHandle: `aside:/artifact/${artifact}/annual%20plan.pdf`},
      {sourceKind: 'instance', handle: 'aside:/', filePath: instanceFile, field: 'body', targetHandle: `aside:/artifact/${artifact}`},
    ]);
  });

  it('checks entry tag fields, other projects’ declarations, occurrence provenance, and automation prompt fields', () => {
    const automation = (indent = '') => [
      'automations:', '  morning:', '    schedule: {at: 2120-11-20T12:00}',
      `    run: {model: CODEX_TEST, prompt: "${artifact}"}`, '',
    ].map(line => line ? `${indent}${line}` : line).join('\n');
    manifest(automation());
    weekly('', `projects: [${project}]\nactions: [${action}]\n`);
    named('project', project, '');
    named('project', '2026-07-17-source', '', `related_projects:\n  - project: ${project}\n${automation()}`);
    named('action', action, '', 'recurrence:\n  - dtstart: 2120-11-20\n    rrule: FREQ=YEARLY\n');
    named('action', '2026-07-17-occurrence', '',
      `occurrence: {template: ${action}, original: 2120-11-20}\ndelegation:\n  run: {model: CODEX_TEST, prompt: "${artifact}"}\n`);
    named('artifact', artifact);

    expect(check('project', project).backlinks.map(ref => ref.field)).toEqual(['projects', 'related_projects']);
    expect(check('action', action).backlinks.map(ref => ref.field)).toEqual(['occurrence.template', 'actions']);
    expect(check('artifact', artifact).backlinks.map(ref => ref.field)).toEqual(['delegation.run.prompt', 'automations.morning.run.prompt', 'automations.morning.run.prompt']);
    expect(check('artifact', artifact).blocker).toBeUndefined();
  });

  it('protects automation result destinations on both owners while ignoring the target’s own jobs', () => {
    const jobs = `automations:\n  daily:\n    schedule: {cron: "0 9 * * *"}\n    run: {script: echo}\n    resultProjects: [${project}]\n`;
    manifest(jobs);
    named('project', project, '', jobs);
    named('project', '2026-07-17-source', '', jobs);
    const result = check('project', project);
    expect(result.blocker).toBeUndefined();
    expect(result.backlinks).toMatchObject([
      {sourceKind: 'project', field: 'automations.daily.resultProjects', targetHandle: `aside:/project/${project}`},
      {sourceKind: 'instance', field: 'automations.daily.resultProjects', targetHandle: `aside:/project/${project}`},
    ]);
  });

  it('checks destinations on invalid jobs without blocking unrelated project deletion', () => {
    manifest(`automations:\n  broken: {run: {script: echo}}\n  missingSchedule: {resultProjects: [${project}]}\n`);
    const other = '2026-07-17-other';
    named('project', project);
    named('project', other);
    expect(check('project', other)).toEqual({id: other, handle: `aside:/project/${other}`, backlinks: []});
    const result = check('project', project);
    expect(result.blocker).toBeUndefined();
    expect(result.backlinks).toMatchObject([{sourceKind: 'instance', field: 'automations.missingSchedule.resultProjects'}]);
  });

  it.each(['automations: []', 'automations: {broken: {resultProjects: invalid}}'])(
    'blocks project deletion when destinations could be hidden by %s', fields => {
      manifest(fields + '\n');
      named('project', project);
      expect(check('project', project).blocker).toContain('Incoming references could not be fully checked');
    });

  it('checks native sidebar focuses, entry jumps, view attachments, and recurrence route aliases', () => {
    const savedAction = '2026-07-17-occurrence';
    const savedUrl = `aside:/action/${action}/occurrence/2120-11-20`;
    const projectedUrl = `aside:/action/${action}/occurrence/2121-11-20`;
    const attachment = `aside:/artifact/${artifact}/view.json`;
    const source = new URLSearchParams({source: attachment, search: `aside:/entry/${entry}`});
    manifest(`config:\n  webapp:\n    sidebar:\n      - items:\n` +
      `          - timeline: 'aside:/project/${project}/${entry}?${source}'\n` +
      `          - entity: '${savedUrl}'\n` +
      `          - timeline: '${projectedUrl}'\n` +
      `          - timeline: 'aside://other/project/${project}'\n` +
      `          - timeline: 'aside://review/project/${project}/unrecognized'\n` +
      `          - timeline: 'Search for aside:/artifact/${artifact}'\n`);
    weekly('');
    named('project', project);
    named('action', action, '', 'recurrence:\n  - dtstart: 2120-11-20\n    rrule: FREQ=YEARLY\n');
    named('action', savedAction, '', `occurrence: {template: ${action}, original: 2120-11-20}\n`);
    named('artifact', artifact);
    expect(check('entry', entry).backlinks.map(ref => ref.targetHandle)).toEqual([`aside:/entry/${entry}`]);
    expect(check('project', project).backlinks.map(ref => ref.targetHandle)).toEqual([`aside:/project/${project}`]);
    expect(check('artifact', artifact).backlinks.map(ref => ref.targetHandle)).toEqual([attachment]);
    expect(check('action', savedAction).backlinks.map(ref => ref.targetHandle)).toEqual([savedUrl]);
    expect(check('action', action).backlinks.map(ref => ref.targetHandle)).toContain(projectedUrl);
  });

  it('protects the exact declaration and owner of a local automation URL', () => {
    const uri = `aside:/project/${project}/automation/daily%2Fnotes`;
    manifest();
    const path = named('project', project, '', 'automations: {"daily/notes": {schedule: {cron: "0 9 * * *"}, run: {script: echo}}}\n');
    weekly(uri + '.');
    expect(check('project', project).backlinks).toMatchObject([{targetHandle: uri}]);
    const current = store!.getProject(project)!;
    expect(() => store!.saveProject(project, {...current.frontMatter, automations: undefined}, undefined, path, ['automations'])).toThrow(uri);
    expect(store!.getProject(project)!.frontMatter.automations).toHaveProperty('daily/notes');
  });

  it('checks a removed attachment against the manifest body and saved view source', () => {
    const url = artifactHandle(artifact, 'view.json');
    const view = new URLSearchParams({source: url});
    manifest('', `[Open](aside:/project/${project}?${view})`);
    named('artifact', artifact);
    file(`artifacts/2026/${artifact}/view.json`, '{}');
    store = new Store(root, {reconcile: false});
    expect(() => store!.assertArtifactAttachmentAddressesAvailable(artifact, ['view.json'], '')).toThrow(url);
  });

  it('protects an attachment reached through a supporting-file case alias', () => {
    const path = `artifacts/2026/${artifact}/View.json`;
    const alias = path.toUpperCase();
    manifest('', `[Open](aside:/asset/${alias})`);
    named('artifact', artifact);
    file(path, '{}');
    store = new Store(root, {reconcile: false});
    const check = () => store!.assertArtifactAttachmentAddressesAvailable(artifact, ['View.json'], '');
    if (existsSync(join(root, alias))) expect(check).toThrow(artifactHandle(artifact, 'View.json'));
    else expect(check).not.toThrow();
  });

  it('protects attachment aliases used as direct and composed sidebar targets', () => {
    const path = `artifacts/2026/${artifact}/View.json`;
    const alias = path.toUpperCase();
    const target = artifactHandle(artifact, 'View.json');
    named('artifact', artifact);
    named('project', project);
    file(path, '{}');
    for (const prefix of ['', `project/${project}/`]) {
      manifest(`config:\n  webapp:\n    sidebar:\n      - items:\n          - entity: aside:/${prefix}asset/${alias}\n`);
      const snapshot = new Store(root, {reconcile: false});
      try {
        const check = () => snapshot.assertArtifactAttachmentAddressesAvailable(artifact, ['View.json'], '');
        if (existsSync(join(root, alias))) expect(check).toThrow(target);
        else expect(check).not.toThrow();
      } finally { snapshot.close(); }
    }
  });

  it('rejects a qualified backlink target when a passive workspace instance has the same ID', async () => {
    manifest();
    named('project', project);
    const other = join(root, 'other');
    file('other/aside.md', '---\nid: review\n---\n');
    const host = new InstanceHost(new CalClient(null));
    try {
      host.observeInstances([root, other]);
      const registry = new InstanceRegistry([root, other]);
      registry.activate(root);
      const session = new InstanceSession(registry, lifecycleOperationsFixture({
        knownInstances: async () => [root, other], issues: async () => [],
      }));
      const result = await host.graphql(session, 'query', {
        document: `{
          relative: backlinks(handle: "aside:/project/${project}") { handle }
          qualified: backlinks(handle: "aside://review/project/${project}") { handle }
        }`,
      });
      expect(result.data).toEqual({relative: {handle: `aside:/project/${project}`}, qualified: null});
      expect(result.errors).toMatchObject([{path: ['qualified']}]);
      expect(host.isLoaded(other)).toBe(false);
    } finally {
      await host.close();
    }
  });

  it('blocks an automation removal while the resulting sidebar could hide incoming references', () => {
    manifest([
      'automations: {daily: {schedule: {cron: "0 9 * * *"}, run: {script: echo}}}',
      'config:',
      '  webapp:',
      '    sidebar:',
      '      - items:',
      "          - entity: 'aside:/automation/daily'",
      "          - entity: 'aside:/automation/other'",
      "            timeline: 'aside:/'",
      '',
    ].join('\n'));
    store = new Store(root, {reconcile: false});
    const automationEdits = {remove: ['daily']};
    expect(store.getIssues().map(issue => issue.code)).toContain('invalid_webapp_sidebar');
    expect(() => handleUpdateInstance(store!, {automationEdits})).toThrow(/Incoming references could not be fully checked/);
    expect(store.getManifest().automations).toHaveProperty('daily');
    handleUpdateInstance(store, {automationEdits, webapp: {sidebar: []}});
    expect(store.getManifest().automations).toBeUndefined();
  });

  it('reports known backlinks alongside a blocker if another file cannot be fully checked', () => {
    manifest('', `aside:/project/${project}`);
    named('project', project);
    named('project', '2026-07-17-broken', '', 'related_projects: {project: 2026-07-17-project}\n');
    const result = check('project', project);
    expect(result.blocker).toMatch(/Incoming references could not be fully checked.*2026-07-17-broken/);
    expect(result.backlinks).toMatchObject([{sourceKind: 'instance', targetHandle: `aside:/project/${project}`}]);
    expect(collectManagedBacklinks(store!, {kind: 'project', id: project},
      {signal: new AbortController().signal, check: () => {}})).toMatchObject({
      found: true, issue: result.blocker, backlinks: result.backlinks,
    });
  });

  it('blocks deletion when duplicate source files hide a record from the published map', () => {
    manifest();
    named('project', project);
    const duplicate = '2026-07-17-duplicate';
    named('project', duplicate, `aside:/project/${project}`);
    file(`projects/2027/${duplicate}.md`, '---\nname: Other\ncreated: 2027-06-08T10:00\n---\n');
    const result = check('project', project);
    expect(result.backlinks).toEqual([]);
    expect(result.blocker).toContain(duplicate);
  });
});
