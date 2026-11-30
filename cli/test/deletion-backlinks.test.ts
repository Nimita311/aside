import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {artifactHandle} from '../src/core/artifact-reference.js';
import {instanceAlias} from '../src/core/catalogue.js';
import {projectionId} from '../src/core/recurrence.js';
import {collectDeletionBacklinks, collectManagedBacklinks} from '../src/daemon/managed-backlinks.js';
import type {SourceRecordKind} from '../src/source/source-health.js';
import {Store} from '../src/source/store.js';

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
    const handle = `#artifact/${artifact}`;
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
    expect(observed.backlinks.every(ref => ref.targetHandle === `#artifact/${artifact}/Annual%20Plan.pdf`)).toBe(true);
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
    const path = weekly(`See #project/${project}—today.`);
    named('project', project);
    expect(check('project', project).backlinks).toMatchObject([
      {sourceKind: 'entry', filePath: path, targetHandle: `#project/${project}`},
    ]);
  });

  it('collects deduplicated body handles and file links using the exact destination and excludes the deleted record', () => {
    const instanceFile = manifest('', `Open [this artifact](artifacts/2026/${artifact}.md).`);
    const entryFile = weekly(`#artifact/${artifact} and #artifact/${artifact}, plus [child](../../artifacts/2026/${artifact}/annual%20plan.pdf).\n\n` +
      `[Wrong year](../../artifacts/2025/${artifact}/other.pdf), \`#artifact/${artifact}/example.pdf\`, and [label #artifact/${artifact}/label.pdf](https://example.com).`);
    named('artifact', artifact, `Own attachment #artifact/${artifact}/self.pdf`);
    file(`artifacts/2026/${artifact}/annual plan.pdf`, 'Illustrative attachment');
    file(`artifacts/2026/${artifact}/unrelated.md`, `#artifact/${artifact}/another.pdf`);

    const result = check('artifact', artifact);
    expect(result.blocker).toBeUndefined();
    expect(result.backlinks).toEqual([
      {sourceKind: 'entry', handle: `#entry/${entry}`, filePath: entryFile, field: 'content', targetHandle: `#artifact/${artifact}`},
      {sourceKind: 'entry', handle: `#entry/${entry}`, filePath: entryFile, field: 'content', targetHandle: `#artifact/${artifact}/annual%20plan.pdf`},
      {sourceKind: 'instance', handle: 'aside://review/detail', filePath: instanceFile, field: 'body', targetHandle: `#artifact/${artifact}`},
    ]);
  });

  it('checks entry tag fields, other projects’ declarations, occurrence provenance, and automation prompt fields', () => {
    const automation = (indent = '') => [
      'automations:', '  morning:', '    schedule: {at: 2120-11-20T12:00}',
      `    run: {model: CODEX_TEST, prompt: "#artifact/${artifact}"}`, '',
    ].map(line => line ? `${indent}${line}` : line).join('\n');
    manifest(automation());
    weekly('', `projects: [${project}]\nactions: [${action}]\n`);
    named('project', project, '');
    named('project', '2026-07-17-source', '', `related_projects:\n  - project: ${project}\n${automation()}`);
    named('action', action, '', 'recurrence:\n  - dtstart: 2120-11-20\n    rrule: FREQ=YEARLY\n');
    named('action', '2026-07-17-occurrence', '',
      `occurrence: {template: ${action}, original: 2120-11-20}\ndelegation:\n  run: {model: CODEX_TEST, prompt: "#artifact/${artifact}"}\n`);
    named('artifact', artifact);

    expect(check('project', project).backlinks.map(ref => ref.field)).toEqual(['projects', 'related_projects']);
    expect(check('action', action).backlinks.map(ref => ref.field)).toEqual(['occurrence.template', 'actions']);
    expect(check('artifact', artifact).backlinks.map(ref => ref.field)).toEqual(['delegation.run.prompt', 'automations.morning.run.prompt', 'automations.morning.run.prompt']);
    expect(check('artifact', artifact).blocker).toBeUndefined();
  });

  it('checks native sidebar focuses, entry jumps, view attachments, and recurrence route aliases', () => {
    const savedAction = '2026-07-17-occurrence';
    const savedAlias = projectionId({template: action, original: '2120-11-20'});
    const projectedAlias = projectionId({template: action, original: '2121-11-20'});
    const attachment = `#artifact/${artifact}/view.json`;
    const source = new URLSearchParams({source: attachment, search: `#entry/${entry}`});
    const addresses = instanceAlias('review', root);
    manifest(`config:\n  webapp:\n    sidebar:\n      - items:\n` +
      `          - timeline: 'aside://${addresses}/project/${project}/${entry}?${source}'\n` +
      `          - entity: 'aside://review/action/${encodeURIComponent(savedAlias)}/detail'\n` +
      `          - timeline: 'aside://review/action/${encodeURIComponent(projectedAlias)}'\n` +
      `          - timeline: 'aside://other/project/${project}'\n` +
      `          - timeline: 'aside://review/project/${project}/unrecognized'\n` +
      `          - timeline: 'Search for #artifact/${artifact}'\n`);
    weekly('');
    named('project', project);
    named('action', action, '', 'recurrence:\n  - dtstart: 2120-11-20\n    rrule: FREQ=YEARLY\n');
    named('action', savedAction, '', `occurrence: {template: ${action}, original: 2120-11-20}\n`);
    named('artifact', artifact);
    expect(check('entry', entry).backlinks.map(ref => ref.targetHandle)).toEqual([`#entry/${entry}`]);
    expect(check('project', project).backlinks.map(ref => ref.targetHandle)).toEqual([`#project/${project}`]);
    expect(check('artifact', artifact).backlinks.map(ref => ref.targetHandle)).toEqual([attachment]);
    expect(check('action', savedAction).backlinks.map(ref => ref.targetHandle)).toEqual([`#action/${savedAlias}`]);
    expect(check('action', action).backlinks.map(ref => ref.targetHandle)).toContain(`#action/${projectedAlias}`);
  });

  it('reports known backlinks alongside a blocker if another file cannot be fully checked', () => {
    manifest('', `#project/${project}`);
    named('project', project);
    named('project', '2026-07-17-broken', '', 'related_projects: {project: 2026-07-17-project}\n');
    const result = check('project', project);
    expect(result.blocker).toMatch(/Incoming references could not be fully checked.*2026-07-17-broken/);
    expect(result.backlinks).toMatchObject([{sourceKind: 'instance', targetHandle: `#project/${project}`}]);
    expect(collectManagedBacklinks(store!, {kind: 'project', id: project},
      {signal: new AbortController().signal, check: () => {}})).toMatchObject({
      found: true, issue: result.blocker, backlinks: result.backlinks,
    });
  });

  it('blocks deletion when duplicate source files hide a record from the published map', () => {
    manifest();
    named('project', project);
    const duplicate = '2026-07-17-duplicate';
    named('project', duplicate, `#project/${project}`);
    file(`projects/2027/${duplicate}.md`, '---\nname: Other\ncreated: 2027-06-08T10:00\n---\n');
    const result = check('project', project);
    expect(result.backlinks).toEqual([]);
    expect(result.blocker).toContain(duplicate);
  });
});
