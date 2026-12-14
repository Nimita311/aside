import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { init } from '../src/source/bootstrap.js';
import { buildClientSchema, buildSchema, getIntrospectionQuery, printSchema } from 'graphql';
import { GRAPHQL_SERVER_INSTRUCTIONS } from '../src/mcp/resources.js';

const bundle = join(__dirname, '..', 'dist', 'main.js');
describe.skipIf(!existsSync(bundle))('bundled MCP GraphQL mode', () => {
  let dir: string;
  let graph: Client;
  let cold: Client;
  let workspace: string;
  let daemonDirectory: string;
  let env: Record<string, string>;
  const read = async (name: string, document: string, variables?: Record<string, unknown>, client = graph) => {
    const reply = await client.callTool({ name, arguments: { document, variables } });
    const block = (reply.content as any[]).find(item => item.type === 'text');
    const result = JSON.parse(block.text);
    expect(reply.structuredContent).toEqual(result);
    return { ...result, isError: reply.isError };
  };

  beforeAll(async () => {
    // A private daemon and empty executable path keep schema discovery stable
    // and prevent this transport test from probing installed vendor runtimes.
    daemonDirectory = mkdtempSync('/tmp/aside-gql-daemon-');
    const emptyBin = join(daemonDirectory, 'bin');
    mkdirSync(emptyBin);
    env = {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      PATH: emptyBin,
      ASIDE_DAEMON_HOME: daemonDirectory,
      ASIDE_CAL_BIN: '/nonexistent/aside-cal',
    };
    dir = mkdtempSync('/tmp/aside-graphql-mcp-');
    init(dir, { name: 'MCP GraphQL', description: 'Transport integration' });
    workspace = mkdtempSync('/tmp/aside-graphql-workspace-');
    writeFileSync(join(workspace, '.aside'), 'discovery: false\n');
    graph = new Client({ name: 'graphql-test', version: '1' });
    await graph.connect(new StdioClientTransport({ command: process.execPath, args: [bundle, 'mcp', '--dir', dir], cwd: workspace, env }));
    cold = new Client({ name: 'cold-graphql-test', version: '1' });
    await cold.connect(new StdioClientTransport({ command: process.execPath, args: [bundle, 'mcp'], cwd: workspace, env }));
  }, 20_000);

  afterAll(async () => {
    try {
      await Promise.all([graph?.close(), cold?.close()]);
    } finally {
      try {
        if (env) execFileSync(process.execPath, [bundle, 'daemon', 'stop', '--force'], { env, stdio: 'pipe', timeout: 20_000 });
      } finally {
        if (dir) rmSync(dir, { recursive: true, force: true });
        if (workspace) rmSync(workspace, { recursive: true, force: true });
        if (daemonDirectory) rmSync(daemonDirectory, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it('exposes only the GraphQL tools', async () => {
    expect((await graph.listTools()).tools.map(tool => tool.name)).toEqual([
      'query', 'mutate',
    ]);
    expect((await graph.listTools()).tools.find(tool => tool.name === 'query')!.annotations?.readOnlyHint).toBe(true);
    for (const tool of (await graph.listTools()).tools) {
      expect(tool.description).toContain('aside://graphql/schema');
      expect(tool.inputSchema.properties).toHaveProperty('document');
    }
  });

  it('discovers guides without selection and serves the same live schema as query introspection', async () => {
    expect(graph.getInstructions()).toBe(GRAPHQL_SERVER_INSTRUCTIONS);
    const resources = (await cold.listResources()).resources;
    expect(resources.map(resource => resource.uri)).toEqual([
      'aside://docs/records', 'aside://docs/planning', 'aside://docs/automate',
      'aside://docs/setup', 'aside://docs/about', 'aside://graphql/schema',
    ]);
    for (const resource of resources.filter(resource => resource.mimeType === 'text/markdown')) {
      const reply = await cold.readResource({uri: resource.uri});
      expect(reply.contents[0]).toMatchObject({uri: resource.uri, mimeType: 'text/markdown'});
      expect((reply.contents[0] as any).text.length).toBeGreaterThan(0);
      if (resource.uri === 'aside://docs/records') {
        const text = (reply.contents[0] as any).text;
        for (const guidance of ['showUrl(input:', 'default browser', 'HTTP URL', 'public request origin',
          'deployment authentication', 'aside.resource']) expect(text).toContain(guidance);
      }
    }
    for (const client of [cold, graph]) {
      const reply = await client.readResource({uri: 'aside://graphql/schema'});
      const schema = buildSchema((reply.contents[0] as any).text);
      const query = await client.callTool({name: 'query', arguments: {
        document: getIntrospectionQuery({schemaDescription: true, specifiedByUrl: true, directiveIsRepeatable: true, inputValueDeprecation: true, oneOf: true}),
      }});
      expect(query.isError).toBe(false);
      const live = buildClientSchema((query.structuredContent as any).data);
      expect(printSchema(schema)).toBe(printSchema(live));
    }
  });

  it('keeps schema resources static while the owning instance model catalog changes', async () => {
    const config = join(dir, '.aside');
    const original = existsSync(config) ? readFileSync(config, 'utf8') : undefined;
    const executable = join(env.PATH, 'fixture-model');
    // Discovery checks the executable but never launches this named model.
    writeFileSync(executable, `#!${process.execPath}\nprocess.exit(0);\n`, {mode: 0o755});
    const readSchema = async () => {
      const result = await graph.readResource({uri: 'aside://graphql/schema'});
      return (result.contents[0] as {text: string}).text;
    };
    const modelDocument = '{ __type(name: "AutomationRunInput") { inputFields { name type { name } } } activeInstance { execution { models { name } } } }';
    const originalModels = (await read('query', modelDocument)).data.activeInstance.execution.models;
    const publishedModels = (models: Array<{name: string}>) => vi.waitFor(async () => {
      const result = await read('query', modelDocument);
      expect(result.isError).toBe(false);
      expect(result.data.activeInstance.execution.models).toEqual(models);
      return result;
    }, {timeout: 3000, interval: 25});
    try {
      const originalSchema = await readSchema();
      expect(buildSchema(originalSchema).getType('Model')).toBeUndefined();
      for (const name of ['first_fixture_model', 'changed_fixture_model']) {
        writeFileSync(config, JSON.stringify({execution: {models: {[name]: {command: executable}}}}));
        const sdl = await readSchema();
        expect(sdl).toBe(originalSchema);
        // Direct edits publish through the instance watcher. Observe that
        // publication instead of making this query refresh execution settings.
        const introspection = await publishedModels([{name}]);
        expect(introspection.data.__type.inputFields).toContainEqual({name: 'model', type: {name: 'String'}});
      }
    } finally {
      if (original === undefined) rmSync(config, {force: true});
      else writeFileSync(config, original);
      try {await publishedModels(originalModels);}
      finally {rmSync(executable, {force: true});}
    }
    expect(buildSchema(await readSchema()).getType('Model')).toBeUndefined();
  }, 10_000);

  it('executes GraphQL through the daemon, persists its writes, and rejects mutations through query', async () => {
    const result = await read('mutate', `mutation {
      capture(input: {content: "Connected context", description: "Kickoff",
        projects: [{create: {name: "GraphQL project", description: "Project"}}],
        actions: [{create: {name: "GraphQL action", description: "Action"}}]
      }) { entry { id } createdProjects { id } createdActions { id } }
    }`);
    expect(result.isError).toBe(false);
    const action = result.data.capture.createdActions[0].id;
    const project = result.data.capture.createdProjects[0].id;
    const context = await read('query', `query($id: ID!) {
      project(id: $id) { id actions { nodes { id entries { nodes { entry { content } } } } } }
    }`, { id: project });
    expect(context.data.project.actions.nodes[0]).toEqual({ id: action, entries: { nodes: [{ entry: { content: 'Connected context' } }] } });
    const saved = await read('query', 'query($ids: [ID!]) { actions(where: {ids: $ids}) { nodes { id name } } }', { ids: [action] });
    expect(saved.data.actions.nodes).toEqual([{ id: action, name: 'GraphQL action' }]);
    expect(readFileSync(join(dir, 'actions', action.slice(0, 4), `${action}.md`), 'utf8')).toContain('name: GraphQL action');
    const rejected = await read('query', `mutation { updateAction(id: "${action}", input: {status: DONE}) { action { id } } }`);
    expect(rejected.isError).toBe(true);
    expect(readFileSync(join(dir, 'actions', action.slice(0, 4), `${action}.md`), 'utf8')).not.toContain('resolution:');
  });

  it('returns schema discovery and GraphQL validation errors as structured MCP results', async () => {
    const schema = await read('query', '{ __type(name: "ProjectWhere") { inputFields { name } } }');
    expect(schema.isError).toBe(false);
    expect(schema.data.__type.inputFields.map((field: any) => field.name)).toContain('actions');
    const invalid = await read('query', '{ nonexistent }');
    expect(invalid.isError).toBe(true);
    expect(invalid.errors[0].message).toContain('Cannot query field');
  });

  it('previews and applies a cross-kind Markdown replacement without changing selection', async () => {
    const created = await read('mutate', `mutation {
      capture(input: {content: "Entry bulk-draft-42", description: "bulk-draft-42",
        projects: [{create: {name: "bulk-draft-42 project", description: "Project", body: "Project bulk-draft-42"}}]}) {
        entry { id handle filePath } createdProjects { id handle filePath }
      }
    }`);
    expect(created.isError).toBe(false);
    const {entry, createdProjects: [project]} = created.data.capture;
    const originals = [entry.filePath, project.filePath].map(path => readFileSync(path, 'utf8'));
    const instances = await read('query', '{ activeInstance { path } instances { name path } }', undefined, cold);
    expect(instances.data.activeInstance).toBeNull();
    const instancePath = instances.data.instances.find((instance: {name: string}) => instance.name === 'MCP GraphQL').path;

    const changeFields = 'offset count totalCount nodes { handle filePath before after textTruncated }';
    const previewResult = await read('query', `query($input: BulkMarkdownEditInput!) {
      previewBulkMarkdownEdit(input: $input) {
        planId affectedRecords affectedFiles blockers changes(limit: 1) { ${changeFields} }
      }
    }`, {input: {
      instancePath, select: {entries: {ids: [entry.id]}, projects: {ids: [project.id]}},
      find: {regex: 'bulk-draft-(\\d+)'}, replacement: 'bulk-ready-$1',
    }}, cold);
    expect(previewResult.isError).toBe(false);
    const preview = previewResult.data.previewBulkMarkdownEdit;
    expect(preview).toMatchObject({planId: expect.any(String), affectedRecords: 2, affectedFiles: 2, blockers: [],
      changes: {offset: 0, count: 1, totalCount: 2}});
    const nextPage = await read('query', `query($planId: ID!) {
      bulkMarkdownEditPreview(planId: $planId) { changes(offset: 1, limit: 1) { ${changeFields} } }
    }`, {planId: preview.planId}, cold);
    expect(nextPage.isError).toBe(false);
    const second = nextPage.data.bulkMarkdownEditPreview.changes;
    expect(second).toMatchObject({offset: 1, count: 1, totalCount: 2});
    expect([...preview.changes.nodes, ...second.nodes]).toEqual(expect.arrayContaining([
      {handle: entry.handle, filePath: entry.filePath, before: 'Entry bulk-draft-42', after: 'Entry bulk-ready-42', textTruncated: false},
      {handle: project.handle, filePath: project.filePath, before: 'Project bulk-draft-42', after: 'Project bulk-ready-42', textTruncated: false},
    ]));
    expect([entry.filePath, project.filePath].map(path => readFileSync(path, 'utf8'))).toEqual(originals);

    const applied = await read('mutate', `mutation($planId: ID!) {
      applyBulkMarkdownEdit(planId: $planId) { changedRecords changedFiles error }
    }`, {planId: preview.planId}, cold);
    expect(applied.isError).toBe(false);
    expect(applied.data.applyBulkMarkdownEdit).toEqual({changedRecords: 2, changedFiles: 2, error: null});
    expect(applied.extensions.mutations).toEqual([{operation: 'applyBulkMarkdownEdit', error: null, changes: expect.arrayContaining([
      expect.objectContaining({kind: 'entry', id: entry.id, path: entry.filePath, effect: 'UPDATED'}),
      expect.objectContaining({kind: 'project', id: project.id, path: project.filePath, effect: 'UPDATED'}),
    ])}]);
    const after = await read('query', `query($entry: ID!, $project: ID!) {
      entry(id: $entry) { description content } project(id: $project) { name body }
    }`, {entry: entry.id, project: project.id});
    expect(after.data).toEqual({entry: {description: 'bulk-draft-42', content: 'Entry bulk-ready-42'},
      project: {name: 'bulk-draft-42 project', body: 'Project bulk-ready-42'}});
    expect((await read('query', '{ activeInstance { path } }', undefined, cold)).data.activeInstance).toBeNull();
  });

  it('exposes reciprocal project relations and both direct and managed backlinks over MCP', async () => {
    const created = await read('mutate', `mutation {
      capture(input: {content: "Relationship context", description: "Relationships",
        projects: [{create: {name: "Link overview", description: "Overview"}}, {create: {name: "Link detail", description: "Detail"}}]
      }) { entry { id filePath } createdProjects { id filePath } }
    }`);
    expect(created.isError).toBe(false);
    const {entry: {id: entry, filePath: entryPath}, createdProjects: [{id: overview}, {id: detail, filePath: detailPath}]} = created.data.capture;
    const overviewHandle = `aside:/project/${overview}`;
    const backlinkFields = 'count totalCount offset nodes {sourceKind handle filePath field targetHandle}';
    const updated = await read('mutate', `mutation {
      outgoing: updateProject(id: "${overview}", input: {relatedProjects: {upsert: [{projectId: "${detail}", description: "Discover detail"}]}}) { project { id } }
      incoming: updateProject(id: "${detail}", input: {relatedProjects: {upsert: [{projectId: "${overview}", description: "Discover overview"}]}}) { project { id } }
      updateEntry(id: "${entry}", input: {content: "aside:/project/${overview}"}) { entry { id } }
    }`);
    expect(updated.isError).toBe(false);
    const linked = await read('query', `{
      project(id: "${overview}") {
        relatedProjects { count totalCount nodes { project { id } direction outgoingDescription incomingDescription } }
        backlinks { count nodes { __typename ... on Entry { id } } }
      }
      entry(id: "${entry}") { links { count totalCount nodes { __typename ... on Project { id } } } }
      backlinks(handle: "${overviewHandle}") {handle complete issue ${backlinkFields}}
      secondPage: managedBacklinks(handle: "${overviewHandle}", offset: 1, limit: 1) {
        targetHandle count totalCount offset nodes {sourceKind sourceHandle filePath field targetHandle}
      }
    }`);
    expect(linked.isError).toBe(false);
    expect(linked.data.project.relatedProjects).toEqual({count: 1, totalCount: 1, nodes: [{project: {id: detail}, direction: 'BIDIRECTIONAL', outgoingDescription: 'Discover detail', incomingDescription: 'Discover overview'}]});
    expect(linked.data.project.backlinks).toEqual({count: 1, nodes: [{__typename: 'Entry', id: entry}]});
    expect(linked.data.entry.links).toEqual({count: 1, totalCount: 1, nodes: [{__typename: 'Project', id: overview}]});
    const managed = linked.data.backlinks;
    expect(managed).toMatchObject({handle: overviewHandle, complete: true, issue: null, offset: 0, count: 3, totalCount: 3});
    expect(managed.nodes).toEqual(expect.arrayContaining([
      {sourceKind: 'ENTRY', handle: `aside:/entry/${entry}`, filePath: entryPath, field: 'content', targetHandle: overviewHandle},
      {sourceKind: 'ENTRY', handle: `aside:/entry/${entry}`, filePath: entryPath, field: 'projects', targetHandle: overviewHandle},
      {sourceKind: 'PROJECT', handle: `aside:/project/${detail}`, filePath: detailPath, field: 'related_projects', targetHandle: overviewHandle},
    ]));
    const {handle: sourceHandle, ...reference} = managed.nodes[1];
    expect(linked.data.secondPage).toEqual({targetHandle: overviewHandle, offset: 1, count: 1, totalCount: 3,
      nodes: [{...reference, sourceHandle}]});

    const blocked = await read('mutate', `mutation($id: ID!) {deleteProject(id: $id) {deleted backlinks {${backlinkFields}}}}`, {id: overview});
    expect(blocked.isError).toBe(true);
    expect(blocked.data.deleteProject).toMatchObject({deleted: false,
      backlinks: {offset: 0, count: 3, totalCount: 3, nodes: managed.nodes}});
    expect(blocked.extensions.mutations).toEqual([{
      operation: 'deleteProject', error: expect.stringContaining('3 incoming references'), changes: [],
    }]);
  });

  it('scopes artifact backlinks and removes an artifact after bulk Markdown cleanup', async () => {
    const source = join(workspace, 'retired-support.txt');
    writeFileSync(source, 'Attachment content');
    const created = await read('mutate', `mutation($source: String!) {
      createArtifact(input: {name: "Deletion workflow fixture", description: "Deletion workflow fixture", body: "Retired material",
        attachments: [{source: $source, filename: "extra"}]}) {
        artifact { id handle filePath attachments { handle filePath } }
      }
    }`, {source});
    expect(created.isError).toBe(false);
    const artifact = created.data.createArtifact.artifact;
    const [attachment] = artifact.attachments;
    const linked = await read('mutate', `mutation($body: String!) {
      capture(input: {content: $body, description: "Reference for deletion"}) {
        entry { id handle filePath }
      }
    }`, {body: `Retired links ${artifact.handle} and ${attachment.handle}`});
    expect(linked.isError).toBe(false);
    const entry = linked.data.capture.entry;
    const backlinkFields = 'totalCount nodes {targetHandle}';
    const references = await read('query', `query($artifact: String!, $attachment: String!) {
      artifact: backlinks(handle: $artifact) {${backlinkFields}}
      withAttachments: backlinks(handle: $artifact, includeAttachments: true) {${backlinkFields}}
      attachment: backlinks(handle: $attachment) {${backlinkFields}}
    }`, {artifact: artifact.handle, attachment: attachment.handle});
    expect(references.isError).toBe(false);
    expect(references.data).toEqual({
      artifact: {totalCount: 1, nodes: [{targetHandle: artifact.handle}]},
      withAttachments: {totalCount: 2, nodes: [{targetHandle: artifact.handle}, {targetHandle: attachment.handle}]},
      attachment: {totalCount: 1, nodes: [{targetHandle: attachment.handle}]},
    });
    const fields = 'backlinks: managedBacklinks {totalCount nodes {handle: sourceHandle filePath field targetHandle}}';
    const inspect = await read('query', `query($id: ID!) {recordDeletionCheck(kind: ARTIFACT, id: $id) { ${fields} }}`, {id: artifact.id});
    expect(inspect.isError).toBe(false);
    expect(inspect.data.recordDeletionCheck.backlinks).toMatchObject({totalCount: 2, nodes: [
      {handle: entry.handle, filePath: entry.filePath, targetHandle: artifact.handle},
      {handle: entry.handle, filePath: entry.filePath, targetHandle: attachment.handle},
    ]});
    const deletion = `mutation($id: ID!) {deleteArtifact(id: $id) {deleted error recovery ${fields}}}`;
    const blocked = await read('mutate', deletion, {id: artifact.id});
    expect(blocked.isError).toBe(true);
    expect(blocked.data.deleteArtifact).toMatchObject({deleted: false, backlinks: {totalCount: 2}});
    expect(blocked.data.deleteArtifact.recovery).toContain('previewBulkMarkdownEdit');
    expect(blocked.data.deleteArtifact.recovery).toContain('applyBulkMarkdownEdit');
    expect(blocked.extensions.mutations).toEqual([{
      operation: 'deleteArtifact', error: blocked.data.deleteArtifact.error, changes: [],
    }]);
    expect(existsSync(artifact.filePath)).toBe(true);
    const instancePath = realpathSync(dir);
    const preview = await read('query', `query($input: BulkMarkdownEditInput!) {
      previewBulkMarkdownEdit(input: $input) {planId affectedRecords}
    }`, {input: {instancePath, select: {entries: {ids: [entry.id]}},
      find: {regex: `${artifact.handle}(?:/extra)?`}, replacement: ''}});
    expect(preview.data.previewBulkMarkdownEdit).toMatchObject({planId: expect.any(String), affectedRecords: 1});
    const apply = await read('mutate', `mutation($id: ID!) {applyBulkMarkdownEdit(planId: $id) {changedRecords error}}`,
      {id: preview.data.previewBulkMarkdownEdit.planId});
    expect(apply.data.applyBulkMarkdownEdit).toEqual({changedRecords: 1, error: null});
    const removed = await read('mutate', deletion, {id: artifact.id});
    expect(removed.isError).toBe(false);
    expect(removed.data.deleteArtifact).toMatchObject({deleted: true, error: null, backlinks: {totalCount: 0}});
    expect(removed.extensions.mutations[0].changes).toContainEqual(
      expect.objectContaining({kind: 'artifact', id: artifact.id, effect: 'REMOVED', path: artifact.filePath}));
    expect(existsSync(artifact.filePath)).toBe(false);
    expect(existsSync(attachment.filePath)).toBe(false);
    expect(readFileSync(source, 'utf8')).toBe('Attachment content');
    const missing = await read('query', `query($artifact: String!, $attachment: String!) {
      artifact: backlinks(handle: $artifact) {totalCount}
      attachment: backlinks(handle: $attachment) {totalCount}
    }`, {artifact: artifact.handle, attachment: attachment.handle});
    expect(missing.isError).toBe(false);
    expect(missing.data).toEqual({artifact: null, attachment: null});
  });

  it('exposes validation, calendar information, and navigation through GraphQL over MCP', async () => {
    const validation = await read('query', '{ activeInstance { path validation { passed dataChecksRun checks { name passed details } } } }');
    expect(validation.isError).toBe(false);
    expect(validation.data.activeInstance.validation).toMatchObject({ passed: true, dataChecksRun: true });
    expect(validation.data.activeInstance.validation.checks.length).toBeGreaterThan(1);
    const beforeInspection = await cold.callTool({name: 'query', arguments: {document: '{activeInstance{path} instances{path workspace}}'}});
    const selection = (beforeInspection.structuredContent as any).data;
    expect(selection.activeInstance).toBeNull();
    expect(selection.instances.every((instance: any) => !instance.workspace)).toBe(true);
    const inspected = await cold.callTool({name: 'query', arguments: {document: `{
      systemInfo {
        build { version }
        daemon { pid connections tabs logPath startup { present } graphqlLogging { queuedBytes dropped errors } checks { code passed } }
        calendar { authorization calendars { name } diagnostics { category recovery } }
      }
      activeInstance { path }
      instances { path workspace }
    }`}});
    const status = inspected.structuredContent as any;
    expect(status.errors).toBeUndefined();
    expect(status.data.systemInfo).toMatchObject({
      build: {version: expect.any(String)},
      daemon: {
        pid: expect.any(Number), connections: expect.any(Number), tabs: expect.any(Number),
        logPath: expect.stringContaining(daemonDirectory), startup: {present: false},
        graphqlLogging: {queuedBytes: expect.any(Number), dropped: expect.any(Number), errors: expect.any(Number)},
        checks: expect.any(Array),
      },
      calendar: {authorization: 'UNAVAILABLE', calendars: null},
    });
    expect(status.data.systemInfo.daemon.pid).toBeGreaterThan(0);
    expect(status.data.systemInfo.daemon.connections).toBeGreaterThan(0);
    expect(status.data.activeInstance).toBe(selection.activeInstance);
    expect(status.data.instances).toEqual(selection.instances);
    expect(status.data.systemInfo).not.toHaveProperty('instances');
    expect(status.extensions.mutations).toEqual([]);
    const reply = await cold.callTool({ name: 'mutate', arguments: { document: 'mutation { requestCalendarAccess { error authorization calendars { name } diagnostics { category recovery } } }' } });
    const calendar = reply.structuredContent as any;
    expect(reply.isError).toBe(true);
    expect(calendar.data.requestCalendarAccess).toMatchObject({ authorization: 'UNAVAILABLE', calendars: null });
    expect(calendar.data.requestCalendarAccess.error).toMatch(/helper/i);
    expect(calendar.extensions.mutations[0].operation).toBe('requestCalendarAccess');
    const invalidShow = await read('mutate', 'mutation { show(input: {detail: true}) { url outcome } }');
    expect(invalidShow.isError).toBe(true);
    expect(invalidShow.errors[0].message).toContain('requires a project ID or an action ID');
    const mutationType = await read('query', '{ __type(name: "Mutation") { fields { name } } }');
    expect(mutationType.data.__type.fields.map((field: any) => field.name)).toEqual(expect.arrayContaining(['show', 'showUrl', 'requestCalendarAccess']));
  });

  it('discovers and manages instances with no selection, preserving independent sessions and mutation order', async () => {
    const call = async (name: string, document: string, variables?: Record<string, unknown>) => {
      const reply = await cold.callTool({ name, arguments: { document, variables } });
      const result = JSON.parse((reply.content as any[]).find(item => item.type === 'text').text);
      expect(reply.structuredContent).toEqual(result);
      return { ...result, isError: reply.isError };
    };
    const schema = await call('query', '{ __schema { queryType { fields { name } } mutationType { fields { name } } } activeInstance { path } instances { id name path active workspace } }');
    expect(schema.isError).toBe(false);
    expect(schema.data.activeInstance).toBeNull();
    expect(schema.data.instances).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'MCP GraphQL', active: false, workspace: false })]));
    expect(schema.data.__schema.queryType.fields.map((field: any) => field.name)).toEqual(expect.arrayContaining(['instances', 'activeInstance']));
    expect(schema.data.__schema.mutationType.fields.map((field: any) => field.name)).toEqual(expect.arrayContaining(['selectInstance', 'createInstance']));
    const noSelection = await call('query', '{ projects { totalCount } }');
    expect(noSelection.isError).toBe(true);
    expect(noSelection.errors[0].message).toContain('selectInstance');
    const path = join(workspace, 'created');
    const rejected = await call('query', 'mutation($path: String!) { createInstance(input: {path: $path, name: "Rejected", description: "Rejected"}) { error } }', { path });
    expect(rejected.isError).toBe(true);
    expect(existsSync(path)).toBe(false);
    const created = await call('mutate', `mutation($path: String!) {
      createInstance(input: {path: $path, name: "Created", description: "New instance", body: "Use brief summaries.", tutorial: true}) {
        instance { id path name active workspace } tutorialProjectId error
      }
      capture(input: {content: "Created then captured", description: "Ordered write"}) { entry { id content } }
    }`, { path: 'created' });
    expect(created.isError).toBe(false);
    expect(created.data.createInstance).toMatchObject({ instance: { name: 'Created', active: true, workspace: false } });
    expect(created.data.createInstance.instance.path).toBe(realpathSync(path));
    expect(created.data.createInstance.tutorialProjectId).toContain('meet-aside');
    expect(created.data.capture.entry.content).toBe('Created then captured');
    expect(created.extensions.mutations.map((item: any) => item.operation)).toEqual(['createInstance', 'capture']);
    expect(readFileSync(join(path, 'aside.md'), 'utf8')).toContain('Use brief summaries.');
    expect((await call('query', '{ activeInstance { name } projects { totalCount } }')).data).toEqual({ activeInstance: { name: 'Created' }, projects: { totalCount: 1 } });
    expect((await read('query', '{ activeInstance { name workspace } }')).data.activeInstance).toEqual({ name: 'MCP GraphQL', workspace: true });
    const countBefore = (await call('query', '{ entries { totalCount } }')).data.entries.totalCount;
    const failed = await call('mutate', `mutation {
      selectInstance(path: "missing") { instance { path } }
      capture(input: {content: "Must not write to previous instance", description: "Rejected selection"}) { entry { id } }
    }`);
    expect(failed.isError).toBe(true);
    expect(failed.errors).toHaveLength(2);
    expect(failed.errors[0].message).toContain(join(realpathSync(workspace), 'missing'));
    expect(failed.errors[1].message).toContain('Later mutation fields were skipped');
    expect(failed.data).toEqual({selectInstance: null, capture: null});
    expect(failed.extensions.mutations).toEqual([]);
    expect((await call('query', '{ entries { totalCount } }')).data.entries.totalCount).toBe(countBefore);
    const relative = await call('mutate', 'mutation { selectInstance(path: "created") { instance { path } } }');
    expect(relative.isError).toBe(false);
    expect(relative.data.selectInstance.instance.path).toBe(realpathSync(path));
    expect((await call('query', '{ activeInstance { name } }')).data.activeInstance.name).toBe('Created');
    const selected = await call('mutate', `mutation($path: String!) {
      selectInstance(path: $path) { instance { name active workspace } error }
      capture(input: {content: "Selected then captured", description: "Selection write"}) { entry { content } }
    }`, { path: dir });
    expect(selected.isError).toBe(false);
    expect(selected.data.selectInstance.instance).toEqual({ name: 'MCP GraphQL', active: true, workspace: false });
    expect(selected.data.capture.entry.content).toBe('Selected then captured');
    expect(selected.extensions.mutations.map((item: any) => item.operation)).toEqual(['selectInstance', 'capture']);
    expect(readFileSync(join(workspace, '.aside'), 'utf8')).toBe('discovery: false\n');
  });

  it('authors instance automation and reads the same configuration back', async () => {
    const edit = 'mutation($automations: AutomationEditsInput!) { updateInstance(input: {automations: $automations}) { instance { automations { totalCount nodes { name } } } } }';
    const digest = { name: 'digest', schedule: { cron: '0 8 * * *', timezone: 'UTC' }, execution: { command: '/usr/bin/true' } };
    const created = await read('mutate', edit, { automations: { upsert: [digest] } });
    expect(created.isError).toBe(false);
    const queried = await read('query', '{ activeInstance { path automations { nodes { name schedule { cron timezone } execution { command } } } } }');
    expect(queried.data.activeInstance.automations.nodes).toEqual([digest]);
    expect(readFileSync(join(dir, 'aside.md'), 'utf8')).toContain('automations:');
    const changed = await read('mutate', 'mutation { updateInstance(input: {automations: {set: []}}) { instance { automations { totalCount nodes { name } } } } }');
    expect(changed.isError).toBe(false);
    expect(changed.data.updateInstance.instance.automations).toEqual({totalCount: 0, nodes: []});
    const cleared = await read('query', '{ activeInstance { automations { totalCount } } }');
    expect(cleared.data.activeInstance.automations.totalCount).toBe(0);
    expect(readFileSync(join(dir, 'aside.md'), 'utf8')).not.toContain('automations:');
    const rejected = await read('mutate', edit, { automations: { upsert: [{ ...digest, name: 'wrong', schedule: { cron: 'bad' } }] } });
    expect(rejected.isError).toBe(true);
    expect(readFileSync(join(dir, 'aside.md'), 'utf8')).not.toContain('automations:');
  });

  it('mutates recurrence through action commands without expanding the tool surface', async () => {
    const created = await read('mutate', `mutation {
      capture(input: {content: "Reusable recurring work", description: "Routine", actions: [{create: {
        name: "Recurring MCP work", description: "Routine", recurrence: [{dtstart: "2099-01-01", rrule: "FREQ=DAILY"}]
      }}]}) { createdActions { id } }
    }`);
    expect(created.isError).toBe(false);
    const id = created.data.capture.createdActions[0].id;
    const appended = await read('mutate', `mutation {
      updateAction(id: "${id}", input: {recurrence: {append: {dtstart: "2100-01-01", rrule: "FREQ=WEEKLY"}}}) {
        action { recurrence { dtstart rrule } }
      }
    }`);
    expect(appended.isError).toBe(false);
    expect(appended.data.updateAction.action.recurrence).toEqual([
      expect.objectContaining({dtstart: '2099-01-01'}), {dtstart: '2100-01-01', rrule: 'FREQ=WEEKLY'},
    ]);
    const ended = await read('mutate', `mutation {
      updateAction(id: "${id}", input: {recurrence: {setEnd: {
        schedule: {dtstart: "2099-01-01"}, at: "2099-01-03T09:00:00Z"
      }}}) { action { recurrence { dtstart rrule } } }
    }`);
    expect(ended.isError).toBe(false);
    expect(ended.data.updateAction.action.recurrence).toHaveLength(2);
    expect(ended.data.updateAction.action.recurrence[0].rrule).toContain('UNTIL=');
    const removed = await read('mutate', `mutation {
      updateAction(id: "${id}", input: {recurrence: {remove: {dtstart: "2099-01-01"}}}) {
        action { recurrence { dtstart } }
      }
    }`);
    expect(removed.isError).toBe(false);
    expect(removed.data.updateAction.action.recurrence).toEqual([{dtstart: '2100-01-01'}]);
    const dormant = await read('mutate', `mutation {
      updateAction(id: "${id}", input: {recurrence: {remove: {dtstart: "2100-01-01"}}}) {
        action { recurrence { dtstart } }
      }
    }`);
    expect(dormant.isError).toBe(false);
    expect(dormant.data.updateAction.action.recurrence).toEqual([]);
    const replacement = await read('mutate', `mutation { updateAction(id: "${id}", input: {recurrence: []}) { action { id } } }`);
    expect(replacement.isError).toBe(true);
  });
});
