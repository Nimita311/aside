import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {projectionId} from '../src/core/recurrence.js';
import {InstanceHost} from '../src/daemon/host.js';
import {CalClient} from '../src/mcp/calendar/client.js';
import {init} from '../src/source/bootstrap.js';
import {hostGraphQL} from './support/graphql-host.js';

const block = '<div data-region="status">\n\n**Ready**\n\n</div>';
const section = '<h2 data-region="details">Details</h2>\n\nRead on.';
const body = `${block}\n\n${section}\n\n## Elsewhere\n\nUnrelated.`;
const fields = `fragment Regions on LinkTarget {
  handle
  regions { id kind handle body }
  region(id: "status") { id kind handle body }
  missing: region(id: "elsewhere") { id }
}`;

describe('GraphQL Markdown regions', () => {
  let root: string, dir: string, host: InstanceHost;
  beforeEach(() => {
    root = realpathSync(mkdtempSync('/tmp/aside-graphql-regions-'));
    dir = join(root, 'instance');
    init(dir, {name: 'Regions', description: 'Regions'});
    host = new InstanceHost(new CalClient(null));
  });
  afterEach(async () => {
    await host.close();
    rmSync(root, {recursive: true, force: true});
  });
  async function run(document: string, variables?: Record<string, unknown>) {
    return JSON.parse((await hostGraphQL(host, dir, document.startsWith('mutation') ? 'mutate' : 'query', {document, variables})).text);
  }

  it('reads named regions uniformly across all record kinds, including projected occurrences', async () => {
    const result = await run(`mutation($body: String!) {
      capture(input: {description: "Entry", body: $body,
        projects: [{create: {name: "Project", description: "Project", body: $body}}],
        actions: [{create: {name: "Action", description: "Action", body: $body,
          recurrence: [{dtstart: "2026-01-01", rrule: "FREQ=DAILY"}]}}]
      }) { entry { ...Regions } createdProjects { ...Regions } createdActions { id ...Regions } }
      createArtifact(input: {name: "Plan", description: "Plan", body: $body}) { artifact { ...Regions } }
    } ${fields}`, {body});
    expect(result.errors).toBeUndefined();
    const {entry, createdProjects: [project], createdActions: [template]} = result.data.capture;
    const original = '2030-01-01';
    const read = await run(`query($id: ID!) { action(id: $id) { ...Regions } } ${fields}`,
      {id: projectionId({template: template.id, original})});
    expect(read.errors).toBeUndefined();
    expect(read.data.action.handle).toBe(`${template.handle}/occurrence/${original}`);
    for (const owner of [entry, project, template, result.data.createArtifact.artifact, read.data.action]) {
      expect(owner.regions).toEqual([
        {id: 'status', kind: 'BLOCK', handle: `${owner.handle}/region/status`, body: '**Ready**'},
        {id: 'details', kind: 'SECTION', handle: `${owner.handle}/region/details`, body: section},
      ]);
      expect(owner.region).toEqual(owner.regions[0]);
      expect(owner.missing).toBeNull();
    }
  });

  it('resolves mutation-local region links and keeps embeds unexpanded when reading the source', async () => {
    const file = join(root, 'draft.md');
    writeFileSync(file, block);
    const result = await run(`mutation($entry: String!, $file: String!) {
      capture(input: {description: "Entry", body: $entry, projects: [{create: {
        ref: "release", name: "Release", description: "Release", bodyFile: $file
      }}]}) {
        entry { region(id: "report") { body } links { nodes { region(id: "status") { handle body } } } }
        createdProjects { id region(id: "status") { handle body } }
      }
    }`, {entry: '<div data-region="report">\n\n![Status](aside:/ref/release/region/status)\n\n</div>', file});
    expect(result.errors).toBeUndefined();
    const {entry, createdProjects: [project]} = result.data.capture;
    expect(entry.region.body).toBe(`![Status](${project.region.handle})`);
    expect(entry.links.nodes).toEqual([{region: project.region}]);
    const update = await run(`mutation($id: ID!, $body: String!) {
      updateProject(id: $id, input: {body: $body}) { project { region(id: "status") { handle body } } }
    }`, {id: project.id, body: block.replace('Ready', 'Done')});
    expect(update.errors).toBeUndefined();
    expect(update.data.updateProject.project.region).toEqual({...project.region, body: '**Done**'});
  });

  it('rejects a forward reference to an undeclared region before creating its owner', async () => {
    const result = await run(`mutation($body: String!) {
      capture(input: {description: "Entry", body: "![Status](aside:/ref/release/region/missing)",
        projects: [{create: {ref: "release", name: "Release", description: "Release", body: $body}}]
      }) { entry { id } }
    }`, {body});
    expect(result.errors[0].message).toMatch(/missing/);
    expect(result.extensions.mutations).toEqual([]);
    expect(host.load(dir).store.getProjects().size).toBe(0);
  });

  it('rejects duplicate declarations in a nested body file before saving any record', async () => {
    const file = join(root, 'draft.md');
    writeFileSync(file, `${block}\n\n${block}`);
    const result = await run(`mutation($file: String!) {
      capture(input: {description: "Entry", body: "Entry",
        projects: [{create: {name: "First", description: "First"}}],
        actions: [{create: {name: "Second", description: "Second", bodyFile: $file}}]
      }) { entry { id } }
    }`, {file});
    expect(result.errors[0].message).toMatch(/status/);
    const {store} = host.load(dir);
    expect(store.getEntries()).toHaveLength(0);
    expect(store.getProjects().size).toBe(0);
    expect(store.getActions().size).toBe(0);
  });

  it('diagnoses ambiguous IDs in external edits without blocking unrelated updates', async () => {
    const created = await run(`mutation($body: String!) {
      createArtifact(input: {name: "Plan", description: "Plan", body: $body}) { artifact { id filePath } }
    }`, {body});
    const {id, filePath} = created.data.createArtifact.artifact;
    await host.close();
    appendFileSync(filePath, `\n\n${block}\n`);
    host = new InstanceHost(new CalClient(null));
    const read = await run(`query($id: ID!) { artifact(id: $id) { ...Regions } } ${fields}`, {id});
    expect(read.errors).toBeUndefined();
    expect(read.data.artifact.region).toBeNull();
    expect(read.data.artifact.regions.map((region: {id: string}) => region.id)).toEqual(['details']);
    expect(read.extensions.complete).toBe(false);
    expect(read.extensions.diagnostics).toContainEqual(expect.objectContaining({code: 'invalid_region', file: filePath}));
    const update = await run(`mutation($id: ID!) {
      updateArtifact(id: $id, input: {name: "Revised"}) { artifact { name } error }
    }`, {id});
    expect(update.errors).toBeUndefined();
    expect(update.data.updateArtifact).toEqual({artifact: {name: 'Revised'}, error: null});
  });
});
