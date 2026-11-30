import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {InstanceHost} from '../src/daemon/host.js';
import {CalClient} from '../src/mcp/calendar/client.js';
import {init} from '../src/source/bootstrap.js';
import {hostGraphQL} from './support/graphql-host.js';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {...actual, renameSync: vi.fn(actual.renameSync)};
});
const nativeRename = vi.mocked(renameSync).getMockImplementation()!;

describe('bulk Markdown edit lifecycle', () => {
  let dir: string, host: InstanceHost;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync('/tmp/aside-bulk-markdown-'));
    init(dir, {name: 'Bulk Markdown', description: 'Edit fixture'});
    host = new InstanceHost(new CalClient(null));
    host.configureSources({debounceMs: 60_000, reconciliationIntervalMs: 0});
    vi.mocked(renameSync).mockClear();
  });
  afterEach(async () => {
    vi.mocked(renameSync).mockImplementation(nativeRename);
    await host.close();
    rmSync(dir, {recursive: true, force: true});
  });

  function project(name: string, body: string, created = '2026-07-13T10:00'): string {
    const year = join(dir, 'projects', '2026');
    mkdirSync(year, {recursive: true});
    const path = join(year, `2026-07-13-${name}.md`);
    writeFileSync(path, `---\nname: ${name}\ncreated: ${created}\n---\n\n${body}\n`);
    return path;
  }

  async function query(document: string, variables?: Record<string, unknown>) {
    return JSON.parse((await hostGraphQL(host, dir, 'query', {document, variables})).text);
  }

  async function preview(select: Record<string, object> = {projects: {}}, replacement = 'new') {
    return query(`query($input: BulkMarkdownEditInput!) {
      previewBulkMarkdownEdit(input: $input) {planId affectedRecords affectedFiles blockers changes {nodes {handle before after}}}
    }`, {input: {instancePath: dir, select, find: {literal: 'old'}, replacement}});
  }

  async function apply(planId: string) {
    const document = `mutation($id: ID!) {applyBulkMarkdownEdit(planId: $id) {changedRecords changedFiles error}}`;
    return JSON.parse((await hostGraphQL(host, dir, 'mutate', {document, variables: {id: planId}})).text);
  }

  it('previews a passive instance without loading it or reconciling artifact front matter', async () => {
    const artifactRoot = join(dir, 'artifacts', '2026');
    const id = '2026-07-13-passive';
    const path = join(artifactRoot, `${id}.md`);
    mkdirSync(join(artifactRoot, id), {recursive: true});
    writeFileSync(join(artifactRoot, id, 'attachment.txt'), 'Attachment contents');
    const original = '---\nname: Passive\ncreated: 2026-07-13T10:00\n---\n\nAn old link.\n';
    writeFileSync(path, original);

    const {data, errors} = await preview({artifacts: {}});
    expect(errors).toBeUndefined();
    expect(data.previewBulkMarkdownEdit).toMatchObject({planId: expect.any(String), affectedRecords: 1});
    expect(host.loadedPaths()).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(original);

    const result = await apply(data.previewBulkMarkdownEdit.planId);
    expect(result.errors).toBeUndefined();
    expect(result.data.applyBulkMarkdownEdit).toEqual({changedRecords: 1, changedFiles: 1, error: null});
    expect(readFileSync(path, 'utf8')).toBe(original.replace('old', 'new'));
  });

  it.each(['added', 'changed'])('rejects a plan when an unobserved candidate is %s before apply', async change => {
    const path = project('one', 'old');
    if (change === 'changed') project('two', 'other');
    const {data, errors} = await preview();
    expect(errors).toBeUndefined();
    expect(data.previewBulkMarkdownEdit).toMatchObject({planId: expect.any(String), affectedRecords: 1});
    project('two', 'old');
    const result = await apply(data.previewBulkMarkdownEdit.planId);
    expect(result.errors?.[0].message).toMatch(/changed|stale/i);
    expect(result.extensions.mutations).toEqual([]);
    expect(readFileSync(path, 'utf8')).toContain('\n\nold\n');
  });

  it('rejects apply when raw source changed without changing its published record', async () => {
    const path = project('one', 'old');
    const {data, errors} = await preview();
    expect(errors).toBeUndefined();
    const edited = readFileSync(path, 'utf8').replace('name: one', 'name: one # preserve this');
    writeFileSync(path, edited);
    const result = await apply(data.previewBulkMarkdownEdit.planId);
    expect(result.errors?.[0].message).toMatch(/source changed/);
    expect(result.extensions.mutations).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(edited);
  });

  it('writes one weekly file for several changed entries and reports each entry', async () => {
    const year = join(dir, 'notes', '2026');
    mkdirSync(year, {recursive: true});
    const path = join(year, '2026-07-13.md');
    const original = '---\nweek: 29\nweek_start: 2026-07-13\nweek_end: 2026-07-19\n---\n'
      + '---\n```entry\ncreated: 2026-07-13T10:00\n```\n\nFirst old\n\n'
      + '---\n```entry\ncreated: 2026-07-13T11:00\n```\n\nSecond old\n';
    writeFileSync(path, original);
    const {data, errors} = await preview({entries: {}}, '');
    expect(errors).toBeUndefined();
    expect(data.previewBulkMarkdownEdit).toMatchObject({affectedRecords: 2, affectedFiles: 1});
    const result = await apply(data.previewBulkMarkdownEdit.planId);
    expect(result.errors).toBeUndefined();
    expect(result.data.applyBulkMarkdownEdit).toEqual({changedRecords: 2, changedFiles: 1, error: null});
    expect(result.extensions.mutations[0].changes).toEqual(expect.arrayContaining([
      expect.objectContaining({kind: 'entry', id: '2026-07-13T10:00', path, fields: ['content']}),
      expect.objectContaining({kind: 'entry', id: '2026-07-13T11:00', path, fields: ['content']}),
    ]));
    expect(vi.mocked(renameSync).mock.calls.filter(([, to]) => to === path)).toHaveLength(1);
    expect(readFileSync(path, 'utf8')).toBe(original.replaceAll('old', ''));
  });

  it('publishes confirmed records when a later file write fails', async () => {
    const first = project('alpha', 'old');
    const second = project('beta', 'old');
    const {data} = await preview();
    const failedFile = data.previewBulkMarkdownEdit.changes.nodes.at(-1).handle.endsWith('beta') ? second : first;
    const savedFile = failedFile === first ? second : first;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (to === failedFile) throw new Error('Simulated write failure');
      nativeRename(from, to);
    });

    const result = await apply(data.previewBulkMarkdownEdit.planId);
    expect(result.errors).toBeUndefined();
    expect(result.data.applyBulkMarkdownEdit).toEqual({changedRecords: 1, changedFiles: 1, error: expect.stringContaining('Partial failure')});
    expect(result.extensions.mutations[0].changes).toMatchObject([{kind: 'project', path: savedFile, fields: ['body']}]);
    expect(readFileSync(savedFile, 'utf8')).toContain('\n\nnew\n');
    expect(readFileSync(failedFile, 'utf8')).toContain('\n\nold\n');
    const readback = await query('{projects { nodes {body} }}');
    expect(readback.data.projects.nodes.map(({body}: {body: string}) => body).sort()).toEqual(['new', 'old']);
    const retry = await apply(data.previewBulkMarkdownEdit.planId);
    expect(retry.errors?.[0].message).toContain('expired');
  });

  it('browses long before-and-after bodies in a saved preview', async () => {
    project('one', 'x'.repeat(2500) + 'old' + 'y'.repeat(2300) + 'old');
    const {data} = await preview();
    const result = await query(`query($id: ID!) {
      bulkMarkdownEditPreview(planId: $id) {
        changes {nodes {textTruncated textOffset beforeLength afterLength before(offset: 4803) after(offset: 4803)}}
      }
    }`, {id: data.previewBulkMarkdownEdit.planId});
    expect(result.errors).toBeUndefined();
    expect(result.data.bulkMarkdownEditPreview.changes.nodes).toEqual([{
      textTruncated: true, textOffset: 1988, beforeLength: 4806, afterLength: 4806, before: 'old', after: 'new',
    }]);
  });
});
