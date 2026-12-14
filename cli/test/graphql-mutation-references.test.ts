import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {InstanceHost} from '../src/daemon/host.js';
import {CalClient} from '../src/mcp/calendar/client.js';
import {init} from '../src/source/bootstrap.js';
import * as models from '../src/automation/models.js';
import {hostGraphQL} from './support/graphql-host.js';

const capture = `mutation($input: CaptureInput!) {
  capture(input: $input) {
    entry { id handle body filePath }
    createdProjects { id handle body filePath }
    createdActions { handle body }
    error
  }
}`;

describe('mutation-local Markdown references through the daemon', () => {
  let home: string, dir: string, host: InstanceHost;
  beforeEach(() => {
    home = realpathSync(mkdtempSync('/tmp/aside-mutation-refs-'));
    dir = join(home, 'instance');
    init(dir, {name: 'References', description: 'References'});
    host = new InstanceHost(new CalClient(null));
  });
  afterEach(async () => {
    await host.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(home, {recursive: true, force: true});
  });

  async function mutate(document: string, variables?: Record<string, unknown>) {
    return JSON.parse((await hostGraphQL(host, dir, 'mutate', {document, variables})).text);
  }

  it('allocates labels at write time when model discovery crosses midnight', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    try {
      vi.setSystemTime(new Date(2026, 9, 8, 23, 59));
      vi.spyOn(models, 'catalogFor').mockImplementation(async () => {
        vi.setSystemTime(new Date(2026, 9, 9, 0, 1));
        return {models: [{name: 'CUSTOM', label: 'Custom', builtin: false, availability: 'AVAILABLE'}], diagnostics: [], revision: 'fixture'};
      });
      const result = await mutate(capture, {input: {
        ref: 'origin', description: 'Review', body: 'See aside:/ref/pr and aside:/ref/instructions.',
        projects: [{create: {ref: 'pr', name: 'Review', description: 'Review', automations: [{
          name: 'check', schedule: {at: '2099-01-01T00:00:00Z'}, execution: {model: 'CUSTOM',
            instructionArtifact: {create: {ref: 'instructions', name: 'Instructions', description: 'Instructions', body: 'Read aside:/ref/origin.'}}},
        }]}}],
      }});
      expect(result.errors).toBeUndefined();
      const {entry, createdProjects: [project]} = result.data.capture;
      expect(entry.id).toBe('2026-10-09T00:01');
      expect(project.id).toBe('2026-10-09-review');
      expect(entry.body).toBe(`See ${project.handle} and aside:/artifact/2026-10-09-instructions.`);
      expect(host.load(dir).store.getArtifact('2026-10-09-instructions')?.body).toBe(`Read ${entry.handle}.`);
    } finally {vi.useRealTimers();}
  });

  it('persists forward, reciprocal, and self links using the allocated entry, project, and action handles', async () => {
    const source = join(home, 'entry.md');
    const draft = 'Review [project](aside:/ref/pr) with aside:/ref/task. Example: `aside:/ref/missing`.';
    writeFileSync(source, draft);
    const result = await mutate(capture, {input: {
      ref: 'origin', description: 'Review', bodyFile: source,
      projects: [{create: {ref: 'pr', name: 'PR 42', description: 'Project', body: 'Started at aside:/ref/origin. See aside:/ref/pr#details.'}}],
      actions: [{create: {ref: 'task', name: 'Review', description: 'Task', body: 'Review aside:/ref/pr.'}}],
    }});
    expect(result.errors).toBeUndefined();
    const {entry, createdProjects: [project], createdActions: [task], error} = result.data.capture;
    expect(error).toBeNull();
    expect(entry.body).toBe(`Review [project](${project.handle}) with ${task.handle}. Example: \`aside:/ref/missing\`.`);
    expect(project.body).toBe(`Started at ${entry.handle}. See ${project.handle}#details.`);
    expect(task.body).toBe(`Review ${project.handle}.`);
    expect(readFileSync(entry.filePath, 'utf8')).toContain(entry.body);
    expect(readFileSync(project.filePath, 'utf8')).toContain(project.body);
    expect(readFileSync(source, 'utf8')).toBe(draft);
  });

  it('binds the attachment URL to its exact imported filename and preserves attachment bytes', async () => {
    const source = join(home, 'notes.txt');
    writeFileSync(source, 'Literal aside:/ref/unknown');
    const result = await mutate(`mutation($input: CreateArtifactInput!) {
      createArtifact(input: $input) {artifact {body attachments {handle filePath}} error}
    }`, {input: {
      ref: 'guide', name: 'Guide', description: 'Guide', body: '[Notes](aside:/ref/guide/review%20notes.txt)',
      attachments: [{source, filename: 'review notes.txt'}],
    }});
    expect(result.errors).toBeUndefined();
    const {artifact, error} = result.data.createArtifact;
    expect(error).toBeNull();
    const [attachment] = artifact.attachments;
    expect(artifact.body).toBe(`[Notes](${attachment.handle})`);
    expect(readFileSync(attachment.filePath, 'utf8')).toBe('Literal aside:/ref/unknown');
  });

  it('links to an existing attachment adopted when the artifact record is created', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date(2028, 3, 12, 12));
    const directory = join(dir, 'artifacts', '2028', '2028-04-12-guide');
    mkdirSync(directory, {recursive: true});
    writeFileSync(join(directory, 'chart.txt'), 'Archived chart');
    const result = await mutate(`mutation {
      createArtifact(input: {ref: "guide", name: "Guide", description: "Guide", body: "Read aside:/ref/guide/chart.txt."}) {
        artifact {body attachments {handle filePath}} error
      }
    }`);
    expect(result.errors).toBeUndefined();
    const {artifact, error} = result.data.createArtifact;
    expect(error).toBeNull();
    const [chart] = artifact.attachments;
    expect(artifact.body).toBe(`Read ${chart.handle}.`);
    expect(readFileSync(chart.filePath, 'utf8')).toBe('Archived chart');
  });

  it('links an edited entry to a newly added project while preserving its existing tag', async () => {
    const created = await mutate(capture, {input: {body: 'Origin', description: 'Origin',
      projects: [{create: {name: 'Inbox', description: 'Inbox'}}]}});
    expect(created.errors).toBeUndefined();
    const {entry, createdProjects: [inbox]} = created.data.capture;
    const edited = await mutate(`mutation($id: ID!, $input: UpdateEntryInput!) {
      updateEntry(id: $id, input: $input) {
        entry {handle body projects(relationship: TAGGED) {nodes {project {handle}}}}
        createdProjects {handle body}
        error
      }
    }`, {id: entry.id, input: {
      body: 'Continued as aside:/ref/review.',
      projects: {add: [{create: {ref: 'review', name: 'PR review', description: 'PR', body: `Opened from ${entry.handle}.`}}]},
    }});
    expect(edited.errors).toBeUndefined();
    const {entry: updated, createdProjects: [review], error} = edited.data.updateEntry;
    expect(error).toBeNull();
    expect(updated.handle).toBe(entry.handle);
    expect(updated.body).toBe(`Continued as ${review.handle}.`);
    expect(review.body).toBe(`Opened from ${entry.handle}.`);
    expect(updated.projects.nodes.map((node: {project: {handle: string}}) => node.project.handle).sort())
      .toEqual([inbox.handle, review.handle].sort());
  });

  it('resolves sibling prompt artifacts and the edited project body before persisting the prompts', async () => {
    vi.spyOn(models, 'catalogFor').mockResolvedValue({
      models: [{name: 'CUSTOM', label: 'Custom', builtin: false, availability: 'AVAILABLE'}], diagnostics: [], revision: 'fixture',
    });
    const initial = await mutate(capture, {input: {body: 'Origin', description: 'Origin',
      projects: [{create: {name: 'Review', description: 'Review'}}]}});
    expect(initial.errors).toBeUndefined();
    const projectId = initial.data.capture.createdProjects[0].id;
    const jobs = [['first', 'second'], ['second', 'first']].map(([name, sibling]) => ({
      name, schedule: {at: '2099-01-01T00:00:00Z'}, execution: {model: 'CUSTOM',
        instructionArtifact: {create: {ref: name, name, description: 'Instructions', body: `Also read aside:/ref/${sibling}.`}}},
    }));
    const result = await mutate(`mutation($id: ID!, $input: UpdateProjectInput!) {
      updateProject(id: $id, input: $input) {error project {body automations {nodes {name execution {instructionArtifact {handle body}}}}}}
    }`, {id: projectId, input: {body: 'Start with aside:/ref/first.', automations: {upsert: jobs}}});
    expect(result.errors).toBeUndefined();
    const {project, error} = result.data.updateProject;
    expect(error).toBeNull();
    const prompts = Object.fromEntries(project.automations.nodes.map((job: any) => [job.name, job.execution.instructionArtifact]));
    expect(project.body).toBe(`Start with ${prompts.first.handle}.`);
    expect(prompts.first.body).toBe(`Also read ${prompts.second.handle}.`);
    expect(prompts.second.body).toBe(`Also read ${prompts.first.handle}.`);
  });

  it.each([
    {name: 'unknown', projectRef: 'pr', body: 'See aside:/ref/missingA and aside:/ref/missingB.', diagnostics: ['missingA', 'missingB']},
    {name: 'duplicate', projectRef: 'entry', body: 'See aside:/ref/entry.', diagnostics: ['entry', 'duplicate']},
  ])('rejects $name refs before creating any record', async ({name, projectRef, body, diagnostics}) => {
    const result = await mutate(capture, {input: {
      ref: 'entry', body: name === 'unknown' ? 'See aside:/ref/missingA.' : 'Root', description: 'Root',
      projects: [{create: {ref: projectRef, name: 'Project', description: 'Project'}}],
      actions: [{create: {name: 'Task', description: 'Task', body}}],
    }});
    const messages = result.errors.map((error: {message: string}) => error.message).join('\n').toLowerCase();
    for (const issue of diagnostics) expect(messages).toContain(issue.toLowerCase());
    if (name === 'unknown') {
      expect(messages).toContain('input.body: unknown ref "missinga"');
      expect(messages).toContain('input.actions.0.create.body: unknown ref "missinga"');
      expect(messages).toContain('input.actions.0.create.body: unknown ref "missingb"');
      expect(messages.match(/declared refs in this mutation field/g)).toHaveLength(1);
      expect(messages).toContain('declared refs in this mutation field: "entry", "pr".');
    }
    expect(result.extensions.mutations).toEqual([]);
    expect(readdirSync(dir, {recursive: true, encoding: 'utf8'}).filter(path => path.endsWith('.md'))).toEqual(['aside.md']);
  });

  it('lets sibling mutation fields reuse a label for different entries', async () => {
    const result = await mutate(`mutation {
      first: capture(input: {ref: "origin", description: "First", body: "aside:/ref/origin"}) {entry {id handle body}}
      second: capture(input: {ref: "origin", description: "Second", body: "aside:/ref/origin"}) {entry {id handle body}}
    }`);
    expect(result.errors).toBeUndefined();
    const first = result.data.first.entry, second = result.data.second.entry;
    expect(first.id).not.toBe(second.id);
    expect(first.body).toBe(first.handle);
    expect(second.body).toBe(second.handle);
  });

  it('rejects a label declared only by a sibling field', async () => {
    const result = await mutate(`mutation {
      first: capture(input: {description: "Unresolved", body: "aside:/ref/other"}) {entry {id}}
      second: capture(input: {ref: "other", description: "Other", body: "Other"}) {entry {id}}
    }`);
    expect(result.errors.some((error: {message: string}) => error.message.includes('other'))).toBe(true);
    expect(host.load(dir).store.getEntries().every(entry => entry.content === 'Other')).toBe(true);
  });
});
