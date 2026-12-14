import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { stringify } from 'yaml';
import { artifactAttachmentPath } from '../src/core/artifact.js';
import { Daemon } from '../src/daemon/daemon.js';
import { InstanceHost } from '../src/daemon/host.js';
import { CalClient } from '../src/mcp/calendar/client.js';
import { daemonPaths } from '../src/daemon/paths.js';
import type { AutomationInspection } from '../src/automation/controller.js';
import {hostGraphQL} from './support/graphql-host.js';

let root: string, daemon: Daemon, host: InstanceHost;
beforeEach(() => { root = realpathSync(mkdtempSync('/tmp/aside-auto-d-')); });
afterEach(async () => { await daemon?.shutdown(); vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
async function until(check: () => boolean | Promise<boolean>, timeout = 5000): Promise<void> {
  const end = Date.now() + timeout;
  while (!(await check())) { if (Date.now() > end) throw new Error('condition not reached'); await new Promise(resolve => setTimeout(resolve, 20)); }
}
function manifest(instance: string, automations: unknown) { writeFileSync(join(instance, 'aside.md'), `---\n${stringify({ id: 'work', automations })}---\n`); }
async function start(instance: string) {
  const paths = daemonPaths({ ASIDE_DAEMON_HOME: join(root, 'daemon') }); mkdirSync(paths.state, { recursive: true });
  writeFileSync(paths.known, JSON.stringify([instance]));
  host = new InstanceHost(new CalClient(null)); daemon = new Daemon({ paths, host, webPort: 0 }); expect(await daemon.listen()).toBe(true);
}
describe('daemon automation integration', () => {
  it('keeps timeline output across history purge and reports save failures independently', async () => {
    const instance = join(root, 'instance'), projects = ['2026-10-08-alpha', '2026-10-08-beta'];
    const dir = join(instance, 'projects', '2026');
    mkdirSync(dir, {recursive: true});
    for (const id of projects) writeFileSync(join(dir, id + '.md'), `---\nname: ${id}\ncreated: 2026-10-08T12:00\n---\n`);
    const at = new Date(Date.now() + 1500).toISOString();
    const script = (code: string, resultProjects = projects) => ({
      schedule: {at}, run: {script: process.execPath, args: ['-e', code]}, resultProjects,
    });
    manifest(instance, {
      report: script('console.log("# report")'),
      silent: script('process.exit(1)'),
      empty: script('console.error("progress")'),
      missing: script('console.log("test")', ['2026-10-08-missing']),
      off: script('console.log("ignored")', []),
    });
    await start(instance);
    await until(async () => {
      const {runs, jobs} = await host.automationStatus();
      return runs.length === 5 && jobs.every(job => !job.running);
    });
    const {store} = host.load(instance);
    const query = await hostGraphQL(host, instance, 'query', {document: `{
      activeInstance { automationLog { nodes { name status resultEntryId resultError } } }
    }`});
    const {data, errors} = JSON.parse(query.text);
    expect(errors).toBeUndefined();
    const runs = data.activeInstance.automationLog.nodes;
    expect(runs).toEqual(expect.arrayContaining([
      {name: 'report', status: 'SUCCEEDED', resultEntryId: expect.any(String), resultError: null},
      {name: 'silent', status: 'FAILED', resultEntryId: expect.any(String), resultError: null},
      {name: 'empty', status: 'SUCCEEDED', resultEntryId: null, resultError: null},
      {name: 'missing', status: 'SUCCEEDED', resultEntryId: null, resultError: expect.stringContaining('2026-10-08-missing')},
      {name: 'off', status: 'SUCCEEDED', resultEntryId: null, resultError: null},
    ]));
    await host.purgeDiagnostics(instance);
    expect((await host.automationStatus()).runs).toHaveLength(0);
    expect(store.getEntries()).toHaveLength(2);
    expect(store.getEntries().every(entry => entry.meta.projects?.join() === projects.join())).toBe(true);
    expect(store.getNoteIndex().map(note => note.description)).toContain(`instance/report — ${at} — Command succeeded (exit 0)`);
    expect(store.getEntries().some(entry => entry.content.startsWith('> [!WARNING]') && entry.content.includes('exit code 1'))).toBe(true);
    expect(store.getArtifacts().size).toBe(1);
    const [id] = store.getArtifacts().keys();
    expect(store.getEntries().some(entry => entry.content.includes(`[stdout.txt](aside:/artifact/${id}/stdout.txt)`))).toBe(true);
    expect(readFileSync(artifactAttachmentPath(instance, id, 'stdout.txt'), 'utf8')).toBe('# report\n');
  });
  it.each([
    ['instance identity', "require('fs').writeFileSync('aside.md', '---\\nid: other\\n---\\n')", 'identity changed'],
    ['destination project', "require('fs').unlinkSync('projects/2026/2026-10-08-reports.md')", '2026-10-08-reports'],
  ])('checks the %s after the command edits it immediately before exit', async (_what, edit, error) => {
    const instance = join(root, 'instance'), project = '2026-10-08-reports';
    const dir = join(instance, 'projects', '2026');
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, project + '.md'), '---\nname: Reports\ncreated: 2026-10-08T12:00\n---\n');
    manifest(instance, {report: {
      schedule: {at: new Date(Date.now() + 1500).toISOString()},
      run: {script: process.execPath, args: ['-e', `console.log("private report"); ${edit}`]},
      resultProjects: [project],
    }});
    await start(instance);
    await until(async () => {
      const {runs, jobs} = await host.automationStatus();
      return !!runs[0]?.finished && jobs.every(job => !job.running);
    });
    expect((await host.automationStatus()).runs[0]).toMatchObject({status: 'succeeded', resultError: expect.stringContaining(error)});
    const {store} = host.load(instance);
    expect(store.getEntries()).toHaveLength(0);
    expect(store.getArtifacts().size).toBe(0);
  });

  it('saves a shutdown cancellation with the original destinations after the job is removed', async () => {
    const instance = join(root, 'instance'), project = '2026-10-08-reports';
    const dir = join(instance, 'projects', '2026');
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, project + '.md'), '---\nname: Reports\ncreated: 2026-10-08T12:00\n---\n');
    manifest(instance, {watch: {
      schedule: {at: new Date(Date.now() + 1500).toISOString()},
      run: {script: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)']},
      resultProjects: [project],
    }});
    await start(instance);
    await until(async () => !!(await host.automationStatus()).runs[0]?.pid);
    const {store} = host.load(instance);
    manifest(instance, {});
    await until(async () => (await host.automationStatus()).jobs.some(job => job.running && job.enabled === false));
    await host.stopAutomation();
    expect(store.getEntries()).toMatchObject([{meta: {projects: [project]}, content: expect.stringContaining('Aside cancelled the run.')}]);
    expect(store.getArtifacts().size).toBe(0);
  });
  it('discovers a raw YAML built-in selection before its deadline and executes through the compiled worker', async () => {
    const instance = join(root, 'instance'), bin = join(root, 'bin'); mkdirSync(instance); mkdirSync(bin);
    vi.stubEnv('ASIDE_DAEMON_HOME', join(root, 'daemon'));
    vi.stubEnv('PATH', bin + delimiter + dirname(process.execPath));
    const fake = join(bin, 'codex');
    writeFileSync(fake, '#!' + process.execPath + '\n' + `
const fs = require('node:fs');
const log = ${JSON.stringify(join(root, 'vendor.log'))};
if (process.argv[2] === 'app-server') {
  fs.appendFileSync(log, 'discover\\n');
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (message.id === undefined) return;
    const result = message.method === 'model/list' ? { data: [{ model: 'vendor/model.v7', displayName: 'Vendor model' }] } : {};
    console.log(JSON.stringify({ id: message.id, result }));
  });
} else {
  fs.appendFileSync(log, 'execute\\n');
  let prompt = ''; process.stdin.on('data', chunk => prompt += chunk);
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'item.completed', item: {type: 'agent_message', text: '**Done**'}, args: process.argv.slice(2), prompt })));
}
`); chmodSync(fake, 0o700);
    mkdirSync(join(instance, 'artifacts', '2026'), {recursive: true});
    writeFileSync(join(instance, 'artifacts', '2026', '2026-10-08-instructions.md'), '---\nname: Instructions\ncreated: 2026-10-08T12:00\n---\n\nOrganize this instance.');
    mkdirSync(join(instance, 'projects', '2026'), {recursive: true});
    writeFileSync(join(instance, 'projects', '2026', '2026-10-08-reports.md'), '---\nname: Reports\ncreated: 2026-10-08T12:00\n---\n');
    manifest(instance, { raw: { resultProjects: ['2026-10-08-reports'], schedule: { at: new Date(Date.now() + 2500).toISOString() }, run: { model: 'CODEX_VENDOR_MODEL_V7', prompt: '2026-10-08-instructions' } } });
    await start(instance);
    await until(async () => (await host.automationStatus()).runs.some(run => run.resultEntryId || run.resultError));
    const [run] = (await host.automationStatus()).runs;
    expect(run.resultError).toBeUndefined();
    const {store} = host.load(instance);
    expect(store.getEntries()).toMatchObject([{meta: {created: run.resultEntryId}, content: expect.stringMatching(/^> \[!NOTE\][\s\S]*\n\n\*\*Done\*\*$/)}]);
    expect(store.getArtifacts().size).toBe(1); // Only the instruction artifact.
    expect(run.model).toEqual({ name: 'CODEX_VENDOR_MODEL_V7', engine: 'codex', model: 'vendor/model.v7' });
    const output = JSON.parse(readFileSync(join(run.directory, 'stdout.log'), 'utf8'));
    expect(output.args.slice(output.args.indexOf('--model'), output.args.indexOf('--model') + 2)).toEqual(['--model', 'vendor/model.v7']);
    expect(output.prompt).toContain('This is an Aside automation execution.');
    expect(output.prompt).toContain(`Automation: aside://work/automation/raw

The following user instructions are reproduced verbatim from aside://work/artifact/2026-10-08-instructions

Organize this instance.`);
    expect(run.prompt).toBe(output.prompt);
    expect(readFileSync(join(root, 'vendor.log'), 'utf8')).toBe('discover\nexecute\n');
  });
  it('inlines the owner’s latest primary attachment when the agent runs in another instance', async () => {
    const instance = join(root, 'instance'), elsewhere = join(root, 'elsewhere');
    const artifactId = '2026-10-08-instructions';
    const instructions = 'Review **today’s** updates.\n\nPreserve this line break.\n';
    for (const path of [instance, elsewhere]) {
      mkdirSync(join(path, 'artifacts', '2026', artifactId), {recursive: true});
      writeFileSync(join(path, 'artifacts', '2026', artifactId + '.md'),
        '---\nname: Instructions\ncreated: 2026-10-08T12:00\nattachments: [instructions.txt]\n---\n');
      writeFileSync(artifactAttachmentPath(path, artifactId, 'instructions.txt'),
        path === instance ? 'Old instructions.' : 'Wrong instance instructions.');
    }
    writeFileSync(join(elsewhere, 'aside.md'), '---\nid: other\n---\n');
    const agent = join(root, 'read-agent.cjs');
    writeFileSync(agent, `
const prompt = require('node:fs').readFileSync(0, 'utf8');
console.log(JSON.stringify({cwd: process.cwd(), prompt}));
`);
    writeFileSync(join(instance, '.aside'), stringify({execution: {cwd: elsewhere,
      models: {reader: {command: process.execPath, args: [agent]}}}}));
    manifest(instance, {read: {schedule: {at: new Date(Date.now() + 1500).toISOString()},
      run: {model: 'reader', prompt: artifactId}}});
    await start(instance);
    await until(async () => !!(await host.automationStatus()).jobs[0]?.next);
    writeFileSync(artifactAttachmentPath(instance, artifactId, 'instructions.txt'), instructions);
    await until(async () => (await host.automationStatus()).runs.some(run => run.finished));
    const [run] = (await host.automationStatus()).runs;
    expect(run.status, run.error).toBe('succeeded');
    expect(JSON.parse(readFileSync(join(run.directory, 'stdout.log'), 'utf8'))).toEqual({cwd: elsewhere, prompt: run.prompt});
    expect(run.prompt).toBe(`This is an Aside automation execution. The user scheduled this work to run automatically. Follow the user's instructions autonomously.

Automation: aside://work/automation/read

The following user instructions are reproduced verbatim from aside://work/artifact/${artifactId}

${instructions}`);
  });
  it('ingests GraphQL automation writes and disables them immediately', async () => {
    const instance = join(root, 'instance'); mkdirSync(instance); manifest(instance, {});
    await start(instance);
    const automations = { digest: { schedule: { cron: '0 8 * * *', timezone: 'UTC' }, execution: { command: 'echo', args: ['digest'] } } };
    const result = JSON.parse((await hostGraphQL(host, instance, 'mutate', {
      document: 'mutation($jobs: [CreateAutomationInput!]!) { updateInstance(input: {automations: {set: $jobs}}) { instance { automations { nodes { name run { script args } } } } error } }', variables: { jobs: Object.entries(automations).map(([name, definition]) => ({name, ...definition})) },
    })).text);
    expect(result.errors).toBeUndefined();
    await until(async () => { const report = await host.automationStatus(); return report.jobs.length === 1 && !!report.jobs[0].next; });
    const named = (enabled?: boolean) => Object.entries(automations).map(([name, definition]) => ({name, ...definition, ...(enabled === undefined ? {} : {enabled})}));
    const mutate = async (document: string, variables: Record<string, unknown>) => JSON.parse((await hostGraphQL(host, instance, 'mutate', { document, variables })).text);
    const capture = await mutate('mutation($input: CaptureInput!) { capture(input: $input) { createdProjects { automations { nodes { name } } } } }',
      { input: { content: 'Setup digest', description: 'Setup digest', projects: [{ create: { name: 'Digest', description: 'Digest', automations: named() } }] } });
    expect(capture.data.capture.createdProjects[0].automations.nodes).toEqual([{ name: 'digest' }]);
    await until(async () => (await host.automationStatus()).jobs.length === 2);
    const project = (await host.automationStatus()).jobs.find(job => job.definedIn.startsWith('#project/'))!.definedIn.slice('#project/'.length);
    expect((await mutate('mutation($id: ID!, $jobs: [CreateAutomationInput!]!) { updateProject(id: $id, input: {automations: {set: $jobs}}) { error } }', { id: project, jobs: named(false) })).errors).toBeUndefined();
    expect((await mutate('mutation { updateInstance(input: {automations: {set: []}}) { error } }', {})).errors).toBeUndefined();
    await until(async () => { const report = await host.automationStatus(); return report.jobs.length === 1 && !report.jobs[0].next; });
    expect((await host.automationStatus()).runs).toHaveLength(0);
  });
  it('ingests instance and project edits, runs once through the worker and skips past declarations after restart', async () => {
    const instance = join(root, 'instance'); mkdirSync(instance);
    const script = join(instance, 'work.js'); writeFileSync(script, '#!/usr/bin/env node\nconsole.log("executed");'); chmodSync(script, 0o700);
    manifest(instance, { past: { schedule: { at: '2000-01-01T00:00Z' }, run: { script: './work.js' } } });
    await start(instance);
    let report: AutomationInspection;
    await until(async () => (await host.automationStatus()).jobs.length === 1);
    expect((await host.automationStatus()).runs).toHaveLength(0);
    const future = new Date(Date.now() + 1200).toISOString();
    manifest(instance, { once: { schedule: { at: future }, run: { script: './work.js' } }, invalid: { schedule: { cron: 'bad' }, run: { script: './work.js' } } });
    await until(async () => (await host.automationStatus()).jobs.some(job => job.next === future));
    await until(async () => (await host.automationStatus()).runs.some(run => run.status === 'succeeded'));
    report = await host.automationStatus(); expect(report.runs).toHaveLength(1);
    expect(readFileSync(join(report.runs[0].directory, 'stdout.log'), 'utf8')).toBe('executed\n');
    expect(report.jobs.some(job => job.error?.includes('five'))).toBe(true);
    expect(host.issues(instance).some(issue => issue.code === 'automation_error')).toBe(true);
    const projectDir = join(instance, 'projects', '2026'); mkdirSync(projectDir, { recursive: true });
    const file = join(projectDir, '2026-10-08-notes.md');
    writeFileSync(file, `---\n${stringify({ name: 'Notes', created: '2026-10-08T12:00', automations: { daily: { schedule: { cron: '0 8 * * *', timezone: 'UTC' }, run: { script: './work.js' } } } })}---\n`);
    await until(async () => (await host.automationStatus()).jobs.some(job => job.definedIn === '#project/2026-10-08-notes'));
    const ended = JSON.parse((await hostGraphQL(host, instance, 'mutate', { document: 'mutation { updateProject(id: "2026-10-08-notes", input: {ended: "2026-10-08T12:00"}) { error } }' })).text);
    expect(ended.errors).toBeUndefined();
    await until(async () => !(await host.automationStatus()).jobs.some(job => job.definedIn === '#project/2026-10-08-notes'));
    await daemon.shutdown(); await start(instance);
    await until(async () => (await host.automationStatus()).jobs.length === 2);
    report = await host.automationStatus(); expect(report.runs).toHaveLength(1); expect(report.jobs.every(job => !job.next)).toBe(true);
  });
  it('blocks duplicate instance identities and resumes after resolving the conflict', async () => {
    const one = join(root, 'one'), two = join(root, 'two'); mkdirSync(one); mkdirSync(two);
    const automation = { digest: { schedule: { cron: '0 8 * * *', timezone: 'UTC' }, run: { script: 'echo' } } };
    manifest(one, automation); manifest(two, automation);
    await start(one); host.load(two);
    await until(async () => { const report = await host.automationStatus(); return report.jobs.length === 2 && report.jobs.every(job => !!job.error); });
    writeFileSync(join(two, 'aside.md'), `---\n${stringify({ id: 'personal', automations: automation })}---\n`);
    await until(async () => { const report = await host.automationStatus(); return report.jobs.length === 2 && report.jobs.every(job => !!job.next && !job.error); });
  });
});
