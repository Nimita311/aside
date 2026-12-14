import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {InstanceHost} from '../src/daemon/host.js';
import {CalClient} from '../src/mcp/calendar/client.js';
import {init} from '../src/source/bootstrap.js';
import {hostGraphQL} from './support/graphql-host.js';

describe('guarded record deletion', () => {
  let dir: string, host: InstanceHost;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync('/tmp/aside-delete-record-'));
    init(dir, {name: 'Deletion fixture', description: 'Guarded record deletion'});
    host = new InstanceHost(new CalClient(null));
    host.configureSources({debounceMs: 60_000, reconciliationIntervalMs: 0});
  });

  afterEach(async () => {
    await host.close();
    rmSync(dir, {recursive: true, force: true});
  });

  function write(relative: string, contents: string | Buffer): string {
    const path = join(dir, relative);
    mkdirSync(dirname(path), {recursive: true});
    writeFileSync(path, contents);
    return path;
  }

  async function request(tool: 'query' | 'mutate', document: string, id: string) {
    return JSON.parse((await hostGraphQL(host, dir, tool, {document, variables: {id}})).text);
  }

  it('rechecks the current source and reports links added since a clean inspection', async () => {
    const id = '2026-07-13-follow-up';
    const path = write(`actions/2026/${id}.md`, '---\nname: Follow up\ncreated: 2026-07-13T10:00\n---\n\nAction body\n');
    host.load(dir);
    const inspect = `query($id: ID!) {
      recordDeletionCheck(kind: ACTION, id: $id) {backlinks {totalCount}}
    }`;
    const clean = await request('query', inspect, id);
    expect(clean.errors).toBeUndefined();
    expect(clean.data.recordDeletionCheck.backlinks.totalCount).toBe(0);

    const link = `[Follow up][action]\n\n[action]: ../../actions/2026/${id}.md`;
    const source = write('projects/2026/2026-07-13-project.md',
      `---\nname: Project\ncreated: 2026-07-13T11:00\n---\n\n${link}\n`);
    const mutate = `mutation($id: ID!) {
      deleteAction(id: $id) {deleted backlinks {complete issue totalCount nodes {handle filePath targetHandle}}}
    }`;
    const blocked = await request('mutate', mutate, id);
    expect(blocked.extensions.complete).toBe(true);
    expect(blocked.data.deleteAction).toEqual({deleted: false, backlinks: {complete: true, issue: null, totalCount: 1, nodes: [
      {handle: 'aside:/project/2026-07-13-project', filePath: source, targetHandle: `aside:/action/${id}`},
    ]}});
    expect(blocked.extensions.mutations).toEqual([{
      operation: 'deleteAction', error: expect.stringContaining('1 incoming reference'), changes: [],
    }]);
    expect(existsSync(path)).toBe(true);

    writeFileSync(source, readFileSync(source, 'utf8').replace(link, 'Updated body'));
    const removed = await request('mutate', mutate, id);
    expect(removed.errors).toBeUndefined();
    expect(removed.data.deleteAction).toMatchObject({deleted: true, backlinks: {totalCount: 0}});
    expect(existsSync(path)).toBe(false);
  });

  it('distinguishes a confirmed missing target from an incomplete backlink scan', async () => {
    const id = '2026-07-13-missing';
    const checked = await request('query', `query($id: ID!) {
      recordDeletionCheck(kind: PROJECT, id: $id) {blocker managedBacklinks {complete issue totalCount}}
    }`, id);
    const blocked = await request('mutate', `mutation($id: ID!) {
      deleteProject(id: $id) {deleted error managedBacklinks {complete issue totalCount}}
    }`, id);
    const page = {complete: true, issue: null, totalCount: 0};
    expect(checked.data.recordDeletionCheck).toEqual({blocker: expect.stringContaining('not found'), managedBacklinks: page});
    expect(blocked.data.deleteProject).toEqual({deleted: false, error: checked.data.recordDeletionCheck.blocker, managedBacklinks: page});
    for (const result of [checked, blocked]) {
      expect(result.errors).toBeUndefined();
      expect(result.extensions.diagnostics).not.toContainEqual(expect.objectContaining({code: 'managed_backlinks_incomplete'}));
    }
  });

  it('leaves the target intact when another record cannot be observed completely', async () => {
    const id = '2026-07-13-project';
    const project = write(`projects/2026/${id}.md`, '---\nname: Project\ncreated: 2026-07-13T10:00\n---\n\nBody\n');
    write('actions/2026/2026-07-13-invalid.md', '---\nname: [\n---\n\nUnknown metadata\n');
    const checked = await request('query', `query($id: ID!) {
      recordDeletionCheck(kind: PROJECT, id: $id) {blocker managedBacklinks {complete issue}}
    }`, id);
    const blocked = await request('mutate', `mutation($id: ID!) {
      deleteProject(id: $id) {deleted error managedBacklinks {complete issue}}
    }`, id);
    const issue = checked.data.recordDeletionCheck.blocker;
    expect(issue).toMatch(/incomplete|could not be fully checked/i);
    expect(checked.data.recordDeletionCheck.managedBacklinks).toEqual({complete: false, issue});
    expect(blocked.data.deleteProject).toEqual({deleted: false, error: issue, managedBacklinks: {complete: false, issue}});
    for (const result of [checked, blocked]) {
      expect(result.errors).toBeUndefined();
      expect(result.extensions.complete).toBe(false);
      expect(result.extensions.diagnostics).toContainEqual({severity: 'error', code: 'managed_backlinks_incomplete', message: issue});
    }
    expect(blocked.extensions.mutations).toEqual([{
      operation: 'deleteProject', error: blocked.data.deleteProject.error, changes: [],
    }]);
    expect(existsSync(project)).toBe(true);
  });

  it('reports incomplete backlinks for warm and cold instances when a source contains invalid UTF-8', async () => {
    const id = '2026-07-13-project';
    write(`projects/2026/${id}.md`, '---\nname: Project\ncreated: 2026-07-13T10:00\n---\n\nBody\n');
    write('actions/2026/2026-07-13-valid.md', `---\nname: Action\ncreated: 2026-07-13T11:00\n---\n\naside:/project/${id}\n`);
    write('actions/2026/2026-07-13-invalid.md', Buffer.concat([
      Buffer.from('---\nname: Invalid\ncreated: 2026-07-13T12:00\n---\n\n'),
      Buffer.from([0xff]),
    ]));

    const document = `query($id: String!) {
      backlinks(handle: $id) {totalCount}
      anotherPage: backlinks(handle: $id, offset: 1) {totalCount}
    }`;
    const cold = await request('query', document, `aside:/project/${id}`);
    host.load(dir);
    const warm = await request('query', document, `aside:/project/${id}`);

    for (const result of [cold, warm]) {
      expect(result.errors).toBeUndefined();
      expect(result.data).toEqual({backlinks: {totalCount: 1}, anotherPage: {totalCount: 1}});
      expect(result.extensions.complete).toBe(false);
      expect(result.extensions.diagnostics.filter((issue: {code: string}) => issue.code === 'managed_backlinks_incomplete')).toEqual([
        {severity: 'error', code: 'managed_backlinks_incomplete', message: expect.stringContaining('2026-07-13-invalid.md')},
      ]);
    }
  });
});
