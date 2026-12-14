import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {mkdtempSync, readFileSync, realpathSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {parse} from 'yaml';
import * as models from '../src/automation/models.js';
import {InstanceHost} from '../src/daemon/host.js';
import {executeGraphQL} from '../src/graphql/schema.js';
import {CalClient} from '../src/mcp/calendar/client.js';
import {createArtifact} from '../src/mcp/tools/artifact.js';
import {handleCapture} from '../src/mcp/tools/capture.js';
import {handleUpdateInstance} from '../src/mcp/tools/instance.js';
import {init} from '../src/source/bootstrap.js';
import {Store} from '../src/source/store.js';
import {hostGraphQL} from './support/graphql-host.js';

let root: string, store: Store;
beforeEach(() => {
  root = realpathSync(mkdtempSync('/tmp/aside-graphql-naming-'));
  init(root, {name: 'Naming', description: 'GraphQL fixture'});
  store = new Store(root);
});
afterEach(() => {
  store.close();
  vi.restoreAllMocks();
  rmSync(root, {recursive: true, force: true});
});

it('writes canonical result project IDs to the existing manifest key and rejects ambiguous edits', async () => {
  const [project] = handleCapture(store, {content: 'Start', description: 'Start',
    projects: [{name: 'Notes', description: 'Notes'}]}).createdProjectIds;
  const host = new InstanceHost(new CalClient(null));
  const manifest = () => readFileSync(join(root, 'aside.md'), 'utf8');
  const edit = async (operations: string) => JSON.parse((await hostGraphQL(host, root, 'mutate', {
    document: `mutation { updateInstance(input: {automations: {${operations}}}) {
      instance { automations { nodes { resultProjectIds resultProjects execution { command } run { script } } } }
    } }`,
  })).text);
  try {
    const created = await edit(`upsert: [{name: "check", schedule: {at: "2099-01-01T00:00:00Z"},
      execution: {command: "echo"}, resultProjectIds: ["${project}"]}]`);
    expect(created.errors).toBeUndefined();
    expect(created.data.updateInstance.instance.automations.nodes).toEqual([{resultProjectIds: [project],
      resultProjects: [project], execution: {command: 'echo'}, run: {script: 'echo'}}]);
    const original = manifest();
    const job = parse(original.split('---')[1]).automations.check;
    expect(job.resultProjects).toEqual([project]);
    expect(job).not.toHaveProperty('resultProjectIds');
    const rejected = await edit('patch: [{name: "check", resultProjectIds: null, resultProjects: []}]');
    expect(rejected.errors).toHaveLength(1);
    expect(rejected.errors[0].message).toContain('resultProjectIds');
    expect(rejected.errors[0].message).toContain('resultProjects');
    expect(manifest()).toBe(original);
    const cleared = await edit('patch: [{name: "check", resultProjectIds: null}]');
    expect(cleared.errors).toBeUndefined();
    expect(cleared.data.updateInstance.instance.automations.nodes[0]).toMatchObject({resultProjectIds: [], resultProjects: []});
    expect(parse(manifest().split('---')[1]).automations.check).not.toHaveProperty('resultProjects');
  } finally { await host.close(); }
});

it('keeps model selection, saved instructions and launched prompt distinct across both spellings', async () => {
  const selector = 'CLAUDE_SONNET', vendorModelId = 'sonnet';
  vi.spyOn(models, 'catalogFor').mockResolvedValue({models: [{name: selector, label: 'Sonnet', builtin: true,
    engine: 'claude', model: vendorModelId, availability: 'AVAILABLE'}], diagnostics: [], revision: 'fixture'});
  const {id} = createArtifact(store, {name: 'Instructions', description: 'Instructions', body: 'Prepare the digest.'});
  const {createdProjectIds: [projectId], createdActionIds: [actionId]} = handleCapture(store, {
    content: 'Context', description: 'Context', projects: [{name: 'Notes', description: 'Notes'}],
    actions: [{name: 'Task', description: 'Task'}],
  });
  handleUpdateInstance(store, {automations: {digest: {schedule: {cron: '0 8 * * *'}, run: {model: selector, prompt: id}}}});
  const definedIn = 'instance fixture', name = 'digest';
  const owner = {definedIn, name, scope: 'instance' as const, key: JSON.stringify([root, definedIn, name])};
  const next = '2099-01-02T08:00:00Z', occurrence = '2099-01-01T08:00:00Z';
  const started = '2099-01-01T08:00:01Z', finished = '2099-01-01T08:00:03Z', prompt = 'Read the instructions artifact.';
  const run = {status: 'succeeded' as const, occurrence, started, finished, prompt,
    latenessMs: 1000, stdoutLog: '/runs/retained/stdout.log', stderrLog: '/runs/retained/stderr.log'};
  const automationRuntime = vi.fn(async () => ({available: true, jobs: [{...owner, running: false, warnings: [], next}],
    runs: [{...run, ...owner, id: 'retained'},
      {...run, id: 'project-run', name, scope: 'project' as const, projectId, definedIn: `#project/${projectId}`,
        key: JSON.stringify([root, `#project/${projectId}`, name])},
      {...run, id: 'action-run', name: 'delegation', scope: 'action' as const, actionId, definedIn: `#action/${actionId}`,
        key: JSON.stringify([root, `#action/${actionId}`, 'delegation'])}]}));
  const result = await executeGraphQL(store, 'query', {document: `query($projectId: ID!, $actionId: ID!) {
    project(id: $projectId) { automationRuns { nodes { id } } automationLog { nodes { id } } }
    action(id: $actionId) { delegationRuns { nodes { id } } delegationLog { nodes { id } } }
    activeInstance {
    execution { models { selector name vendorModelId model } }
    automations { nodes {
      execution { instructionArtifact { id } } run { prompt { id } } nextRunAt next
      runs { nodes { id } } log { nodes { id } }
    } }
    automationRuns { nodes { scheduledFor startedAt finishedAt launchedPrompt } }
    automationLog { nodes { occurrence started finished prompt } }
  } }`, variables: {projectId, actionId}}, {automationRuntime});
  expect(result.errors).toBeUndefined();
  const projectRuns = {nodes: [{id: 'project-run'}]}, actionRuns = {nodes: [{id: 'action-run'}]};
  expect(result.data?.project).toEqual({automationRuns: projectRuns, automationLog: projectRuns});
  expect(result.data?.action).toEqual({delegationRuns: actionRuns, delegationLog: actionRuns});
  const history = {nodes: [{id: 'retained'}]};
  expect(result.data?.activeInstance).toEqual({
    execution: {models: [{selector, name: selector, vendorModelId, model: vendorModelId}]},
    automations: {nodes: [{execution: {instructionArtifact: {id}}, run: {prompt: {id}}, nextRunAt: next, next,
      runs: history, log: history}]},
    automationRuns: {nodes: [{scheduledFor: occurrence, startedAt: started, finishedAt: finished, launchedPrompt: prompt}]},
    automationLog: {nodes: [{occurrence, started, finished, prompt}]},
  });
  expect(automationRuntime).toHaveBeenCalledOnce();
});

it('preserves instance membership, validation labels and Calendar action IDs and authorization', async () => {
  const id = 'task', diagnostic = {category: 'access', reason: 'Denied', recovery: 'Grant access', auth: 'denied' as const};
  const result = await executeGraphQL(store, 'query', {document: `{ activeInstance {
    inWorkspace workspace validation { checks { label name } }
    calendarSync { syncStates { actionId id } issues { actionId id } changes { actionId id }
      failures { actionId id diagnostic { authorization auth } } }
  } }`}, {calendarSync: () => ({syncStates: [{id, status: 'failed'}], failures: [{id, diagnostic}],
    issues: [{id, reason: 'Denied'}], changes: [{id, summary: 'Changed'}]})});
  expect(result.errors).toBeUndefined();
  const action = {actionId: id, id};
  expect(result.data?.activeInstance).toMatchObject({inWorkspace: false, workspace: false, calendarSync: {
    syncStates: [action], issues: [action], changes: [action],
    failures: [{...action, diagnostic: {authorization: 'DENIED', auth: 'DENIED'}}],
  }});
  const {validation} = result.data!.activeInstance as {validation: {checks: {name: string; label: string}[]}};
  expect(validation.checks.length).toBeGreaterThan(0);
  for (const check of validation.checks) expect(check.label).toBe(check.name);
});

it('normalizes show and showUrl inputs before invoking navigation and preserves the browser URL', async () => {
  const url = 'https://example.test/notes', source = 'aside:/artifact/2099-01-01-notes/file.txt';
  const show = vi.fn(async () => ({url, route: '/notes', outcome: 'RETURNED' as const}));
  const showUrl = vi.fn(async () => url);
  const result = await executeGraphQL(store, 'mutation', {document: `mutation {
    show(input: {projectId: "notes", entryId: "item", timelineSourceUrl: "${source}", contains: "draft"}) { browserUrl url }
    legacy: showUrl(input: {project: "notes", entry: "item", source: "${source}", search: "draft"})
    link: showUrl(input: {handle: "aside:/project/notes"})
    asset: showUrl(input: {actionId: "task", assetPath: "assets/sample.txt"})
    attachment: showUrl(input: {artifactId: "notes", filename: "file.txt"})
  }`}, {show, showUrl});
  expect(result.errors).toBeUndefined();
  expect(result.data?.show).toEqual({browserUrl: url, url});
  const input = {project: 'notes', entry: 'item', source, search: 'draft'};
  expect(show).toHaveBeenCalledExactlyOnceWith(input);
  expect(showUrl.mock.calls).toEqual([[input], [{url: 'aside:/project/notes'}],
    [{action: 'task', asset: 'assets/sample.txt'}], [{artifact: 'notes', filename: 'file.txt'}]]);
});

it.each(['show', 'showUrl'])('rejects conflicting %s aliases before earlier mutation effects', async field => {
  const show = vi.fn(async () => ({url: 'https://example.test/', route: '/', outcome: 'OPENED' as const}));
  const result = await executeGraphQL(store, 'mutation', {
    document: `mutation($target: ShowInput!) {
      first: show { outcome }
      second: ${field}(input: $target) ${field === 'show' ? '{ outcome }' : ''}
    }`,
    variables: {target: {projectId: 'a', project: 'b'}},
  }, {show});
  expect(result.errors?.[0]).toMatchObject({message: expect.stringContaining('projectId or project')});
  expect(show).not.toHaveBeenCalled();
  expect(result.extensions?.mutations).toEqual([]);
});
