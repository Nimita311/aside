import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { AutomationRunner, modelCommand } from '../src/automation/execution.js';
import { AgentAnswer } from '../src/automation/agent-answer.js';
import { AUTOMATION_OUTPUT_MAX_BYTES, AUTOMATION_PROMPT_MAX_BYTES } from '../src/core/system-config.js';
import { RunStorage } from '../src/automation/storage.js';
import { compileSchedule } from '../src/automation/schedule.js';
import * as models from '../src/automation/models.js';
import { validateDefinition } from '../src/core/automation.js';
import type { ScheduledJob } from '../src/automation/scheduler.js';
import {readExecutionContextSnapshot} from '../src/source/execution-context.js';
import { parseProjectFile, parseManifest, parseConfig } from '../src/core/parser.js';
import { serializeProject } from '../src/source/serialize.js';
import { Store } from '../src/source/store.js';
import { handleUpdateProject } from '../src/mcp/tools/update.js';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, createWriteStream: vi.fn(actual.createWriteStream) };
});
const nativeCreateWriteStream = vi.mocked(createWriteStream).getMockImplementation()!;

let root: string, storage: RunStorage, runner: AutomationRunner;
beforeEach(() => { vi.mocked(createWriteStream).mockReset().mockImplementation(nativeCreateWriteStream);
  root = realpathSync(mkdtempSync('/tmp/aside-automation-exec-'));
  writeFileSync(join(root, 'aside.md'), '---\nid: work\n---\n');
  mkdirSync(join(root, 'artifacts', '2026'), {recursive: true});
  writeFileSync(join(root, 'artifacts', '2026', '2026-10-08-instructions.md'), '---\nname: Instructions\ncreated: 2026-10-08T12:00\n---\n\nOrganize this project.');
  storage = new RunStorage(join(root, 'runs')); runner = new AutomationRunner(storage); });
afterEach(async () => { vi.useRealTimers(); await runner.close(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  vi.mocked(createWriteStream).mockReset().mockImplementation(nativeCreateWriteStream);
  rmSync(root, { recursive: true, force: true }); });
function job(run: unknown, timeout?: string): ScheduledJob {
  const definition = validateDefinition({ schedule: { at: '2026-10-08T12:00Z' }, run, ...(timeout ? { timeout } : {}) });
  return { key: 'test', root, instance: 'work', definedIn: '#project/2026-10-08-notes', declaration: definition, definition, schedule: compileSchedule(definition.schedule), executionContext: readExecutionContextSnapshot(root) };
}
function script(name: string, body: string): string {
  const path = join(root, name); writeFileSync(path, '#!/usr/bin/env node\n' + body); chmodSync(path, 0o700); return path;
}
async function waitUntil(check: () => boolean, timeout = 4000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for fixture process');
    await delay(20);
  }
}
function processRunning(pid: number): boolean {
  const exists = () => {
    try { process.kill(pid, 0); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
  };
  if (!exists()) return false;
  try {
    // A killed orphan can remain a zombie briefly while its new parent reaps it.
    const status = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return status.length > 0 && !status.startsWith('Z');
  } catch (error) { if (!exists()) return false; throw error; }
}
function processGroupFixture(inheritOutput = false, exitLeader = false): { ready: string; terminated: string } {
  const ready = join(root, 'child-ready.json'), terminated = join(root, 'child-terminated');
  const child = join(root, 'child.cjs');
  writeFileSync(child, `const fs = require('node:fs');
process.on('SIGTERM', () => fs.writeFileSync(${JSON.stringify(terminated)}, 'received'));
fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({pid: process.pid, leader: Number(process.argv[2])}));
setInterval(() => {}, 1000);
`);
  script('leader.cjs', `const fs = require('node:fs');
process.on('SIGTERM', () => process.exit(0));
require('node:child_process').spawn(process.execPath, [${JSON.stringify(child)}, String(process.pid)], {
  stdio: ['ignore', ${JSON.stringify(inheritOutput ? 'inherit' : 'ignore')}, ${JSON.stringify(inheritOutput ? 'inherit' : 'ignore')}]
});
${exitLeader ? `const ready = setInterval(() => { if (fs.existsSync(${JSON.stringify(ready)})) process.exit(0); }, 10);` : 'setInterval(() => {}, 1000);'}
`);
  return { ready, terminated };
}
async function readFixturePids(path: string): Promise<{pid: number; leader: number}> {
  let pids: {pid: number; leader: number} | undefined;
  await waitUntil(() => {
    try { pids = JSON.parse(readFileSync(path, 'utf8')); return true; } catch { return false; }
  });
  return pids!;
}
function cleanFixture(pids: {pid: number; leader: number} | undefined): void {
  if (!pids) return;
  try { process.kill(-pids.leader, 'SIGKILL'); } catch {}
  try { process.kill(pids.pid, 'SIGKILL'); } catch {}
}
describe('automation output capture', () => {
  function agent(engine: 'codex' | 'claude', body: string): ScheduledJob {
    script(engine, body);
    vi.stubEnv('PATH', root + delimiter + process.env.PATH);
    vi.spyOn(models, 'builtinModel').mockReturnValue({engine, model: 'test'});
    const task = job({model: engine.toUpperCase() + '_TEST', prompt: '2026-10-08-instructions'});
    task.definition.resultProjects = ['2026-10-08-notes'];
    return task;
  }

  it('fails a zero-exit agent that closes stdin during prompt delivery', async () => {
    const task = agent('codex', 'process.exit(0);');
    const file = join(root, 'artifacts', '2026', '2026-10-08-instructions.md');
    writeFileSync(file, readFileSync(file, 'utf8') + 'x'.repeat(AUTOMATION_PROMPT_MAX_BYTES - 1024));
    const run = await runner.launch(task, Date.now()).done;
    expect(run).toMatchObject({exitCode: 0, status: 'failed', error: expect.stringContaining('full agent prompt')});
  });

  it('extracts the final agent answer past the retained log limit and flags only overflowing streams', async () => {
    const task = agent('codex', `
      console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',phase:'commentary',text:'working'}}));
      console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',aggregated_output:'x'.repeat(${AUTOMATION_OUTPUT_MAX_BYTES})}}));
      process.stderr.write('y'.repeat(${AUTOMATION_OUTPUT_MAX_BYTES}));
      process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',phase:'final_answer',text:'**Done**'}}));
    `);
    const {directory, done} = runner.launch(task, Date.now());
    expect(await done).toMatchObject({status: 'succeeded', truncated: ['stdout']});
    expect(statSync(join(directory, 'stdout.log')).size).toBe(AUTOMATION_OUTPUT_MAX_BYTES);
    expect(statSync(join(directory, 'stderr.log')).size).toBe(AUTOMATION_OUTPUT_MAX_BYTES);
    expect(readFileSync(join(directory, 'answer.md'), 'utf8')).toBe('**Done**');
  });

  it('captures only successful Claude results, preserving Markdown and whitespace', async () => {
    const task = agent('claude', `
      console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'working'}]}}));
      console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'  **Done**  '}));
    `);
    const {directory, done} = runner.launch(task, Date.now());
    expect((await done).status).toBe('succeeded');
    expect(readFileSync(join(directory, 'answer.md'), 'utf8')).toBe('  **Done**  ');
    task.definition.resultProjects = [];
    const disabled = runner.launch(task, Date.now());
    await disabled.done;
    expect(existsSync(join(disabled.directory, 'answer.md'))).toBe(false);
  });

  it('keeps custom agent output literal even if it looks like a built-in result', async () => {
    const line = JSON.stringify({type: 'result', subtype: 'success', result: '**Done**'});
    const command = script('custom', `console.log(${JSON.stringify(line)});`);
    writeFileSync(join(root, '.aside'), `execution:\n  models:\n    external:\n      command: ${JSON.stringify(command)}\n`);
    const task = job({model: 'external', prompt: '2026-10-08-instructions'});
    task.definition.resultProjects = ['2026-10-08-notes'];
    const {directory, done} = runner.launch(task, Date.now());
    expect((await done).status).toBe('succeeded');
    expect(readFileSync(join(directory, 'stdout.log'), 'utf8')).toBe(line + '\n');
    expect(existsSync(join(directory, 'answer.md'))).toBe(false);
  });

  it.each([
    ['failed process', {type: 'result', subtype: 'success', result: 'ignore'}, 1],
    ['whitespace', {type: 'result', subtype: 'success', result: '  \n'}, 0],
    ['error result', {type: 'result', subtype: 'success', is_error: true, result: 'ignore'}, 0],
  ] as const)('does not publish an answer for %s', async (_name, event, exit) => {
    const task = agent('claude', `console.log(JSON.stringify(${JSON.stringify(event)})); process.exitCode=${exit};`);
    const {directory, done} = runner.launch(task, Date.now());
    expect((await done).exitCode).toBe(exit);
    expect(existsSync(join(directory, 'answer.md'))).toBe(false);
  });

  it('keeps malformed or partial JSON out of the timeline without changing process status', async () => {
    const task = agent('codex', `
      console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'old'}}));
      process.stdout.write('{"type":"item.completed","item":');
    `);
    const {directory, done} = runner.launch(task, Date.now());
    expect(await done).toMatchObject({status: 'succeeded', resultError: expect.stringContaining('Invalid agent output')});
    expect(existsSync(join(directory, 'answer.md'))).toBe(false);
  });

  it('decodes split UTF-8 and keeps the last unphased Codex message', () => {
    const capture = new AgentAnswer('codex');
    const line = (text: string) => JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text}});
    const stream = Buffer.from([line('old'), line('🛠️')].join('\r\n'));
    for (const byte of stream) capture.write(Buffer.from([byte]));
    expect(capture.finish()).toEqual({text: '🛠️', truncated: false});
  });

  it('discards oversized events and resumes at the next complete line', () => {
    const capture = new AgentAnswer('codex');
    const chunk = Buffer.alloc(AUTOMATION_OUTPUT_MAX_BYTES, 'x');
    for (let i = 0; i < 3; i++) capture.write(chunk);
    capture.write(Buffer.from('\n{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}\n'));
    expect(capture.finish()).toEqual({text: 'Done', truncated: false});
  });

  it('truncates the decoded answer at a complete UTF-8 character', () => {
    const capture = new AgentAnswer('claude');
    const prefix = 'a'.repeat(AUTOMATION_OUTPUT_MAX_BYTES - 1);
    capture.write(Buffer.from(JSON.stringify({type: 'result', subtype: 'success', result: prefix + '🔧'})));
    const answer = capture.finish();
    expect(answer.truncated).toBe(true);
    expect(answer.text === prefix).toBe(true);
  });
});

describe('automation execution', () => {
  it('records missing lifecycle settings as a failure without reopening instance configuration or launching work', async () => {
    const marker = join(root, 'launched');
    const command = script('must-not-launch.cjs', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'launched');`);
    const task = job({script: command});
    delete task.executionContext;
    writeFileSync(join(root, '.aside'), 'execution: [invalid]\n');
    await runner.run(task, Date.now());
    expect(storage.history()).toEqual([expect.objectContaining({status: 'failed', error: expect.stringContaining('Lifecycle execution context is unavailable')})]);
    expect(() => readFileSync(marker)).toThrow();
  });

  it('starts in the instance root, passes script arguments without shell interpretation and records output', async () => {
    script('script.js', "console.log(JSON.stringify({cwd:process.cwd(), args:process.argv.slice(2)}));");
    await runner.run(job({ script: './script.js', args: ['$(touch should-not-exist)', 'a b'] }), Date.now());
    const [run] = storage.history(); expect(run.status).toBe('succeeded');
    expect(JSON.parse(readFileSync(join(run.directory, 'stdout.log'), 'utf8'))).toEqual({ cwd: root, args: ['$(touch should-not-exist)', 'a b'] });
    expect(run.cwd).toBe(root);
  });
  it('resolves current instructions at each launch and retains the exact prompt across edits', async () => {
    const artifact = join(root, 'artifacts', '2026', '2026-10-08-instructions.md');
    const fake = script('fake-agent.js', "let prompt=''; process.stdin.on('data', chunk=>prompt+=chunk); process.stdin.on('end',()=>console.log(JSON.stringify({cwd:process.cwd(),prompt,args:process.argv.slice(2)}))); ");
    const config = (cwd: string) => writeFileSync(join(root, '.aside'), `execution:\n  cwd: ${cwd}\n  models:\n    external:\n      command: ${JSON.stringify(fake)}\n      args: [fake-mode]\n`);
    config('.');
    const task = job({ model: 'external', prompt: '2026-10-08-instructions' });
    task.key = JSON.stringify([root, task.definedIn, 'daily/digest #1']);
    await runner.run(task, Date.now());
    const [first] = storage.history();
    const output = JSON.parse(readFileSync(join(first.directory, 'stdout.log'), 'utf8'));
    expect(output.cwd).toBe(root); expect(output.args).toEqual(['fake-mode']);
    expect(output.prompt).toBe("This is an Aside automation execution. The user scheduled this work to run automatically. Follow the user's instructions autonomously.\n\nAutomation: aside://work/project/2026-10-08-notes/automation/daily%2Fdigest%20%231\n\nThe following user instructions are reproduced verbatim from aside://work/artifact/2026-10-08-instructions\n\nOrganize this project.");
    expect(first.prompt).toBe(output.prompt);
    mkdirSync(join(root, 'elsewhere')); config('elsewhere');
    writeFileSync(artifact, '---\nname: Instructions\ncreated: 2026-10-08T12:00\n---\n\nUse current instructions.');
    task.executionContext = readExecutionContextSnapshot(root);
    await runner.run(task, Date.now());
    const second = storage.history().find(run => run.id !== first.id)!;
    expect(second.cwd).toBe(join(root, 'elsewhere')); expect(second.prompt).toBe(first.prompt!.replace('Organize this project.', 'Use current instructions.'));
    rmSync(artifact);
    await runner.run(task, Date.now());
    const third = storage.history().find(run => run.id !== first.id && run.id !== second.id)!;
    expect(third.status).toBe('failed');
    expect(third.error).toContain('2026-10-08-instructions');
    expect(third.pid).toBeUndefined();
    expect(third.prompt).toBeUndefined();
    expect(storage.history().find(run => run.id === first.id)!.prompt).toBe(output.prompt);
  });
  it.each([
    ['invalid YAML', /instructions.*2026-10-08-instructions/i],
    ['invalid UTF-8', /encoded data|utf-8/i],
    ['oversized wrapper', /including execution context/],
    ['symlink', /symlink/i],
    ['changed instance', /identity/],
    ['ambiguous instance', /identity/],
    ['duplicate artifact', /duplicate artifact ID/i],
    ['invalid attachment', /encoded data|utf-8/i],
    ['oversized attachment', /at most/],
  ] as const)('rejects %s before launching the agent', async (state, error) => {
    const id = '2026-10-08-instructions';
    const directory = join(root, 'artifacts', '2026', id);
    const file = directory + '.md';
    const header = '---\nname: Instructions\ncreated: 2026-10-08T12:00\n---\n\n';
    const marker = join(root, 'unexpected-launch');
    const command = script('agent.cjs', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'launched');`);
    writeFileSync(join(root, '.aside'), JSON.stringify({execution: {models: {external: {command}}}}));
    const task = job({model: 'external', prompt: id});
    if (state === 'changed instance') writeFileSync(join(root, 'aside.md'), '---\nid: other\n---\n');
    else if (state === 'ambiguous instance') writeFileSync(join(root, 'aside.md'), '---\nid: other\nid: work\n---\n');
    else if (state === 'duplicate artifact') {
      mkdirSync(join(root, 'artifacts', '2027'));
      writeFileSync(join(root, 'artifacts', '2027', id + '.md'), header + 'Conflicting instructions.');
    } else if (state === 'invalid YAML') writeFileSync(file, '---\nname: [invalid\n---\nDo not launch.');
    else if (state === 'invalid UTF-8') writeFileSync(file, Buffer.concat([Buffer.from(header), Buffer.from([0xff])]));
    else if (state === 'oversized wrapper') writeFileSync(file, header + 'é'.repeat(AUTOMATION_PROMPT_MAX_BYTES / 2));
    else if (state === 'symlink') {rmSync(file); symlinkSync(join(root, 'aside.md'), file);}
    else {
      writeFileSync(file, header);
      mkdirSync(directory);
      writeFileSync(join(directory, 'prompt.txt'), state === 'invalid attachment' ? Buffer.from([0xff]) : Buffer.alloc(AUTOMATION_PROMPT_MAX_BYTES + 1, 'x'));
    }
    const run = await runner.launch(task, Date.now()).done;
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(error);
    expect(run.pid).toBeUndefined();
    expect(run.prompt).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
  });
  it.each(['codex', 'claude'] as const)('launches built-in %s with its exact vendor ID and wrapped prompt', async engine => {
    script(engine, "let prompt=''; process.stdin.on('data', chunk=>prompt+=chunk); process.stdin.on('end',()=>console.log(JSON.stringify({cwd:process.cwd(),prompt,args:process.argv.slice(2)}))); ");
    vi.stubEnv('PATH', root + delimiter + process.env.PATH);
    const vendorModel = 'custom/model-v2:latest';
    const name = engine === 'codex' ? 'CODEX_CUSTOM_MODEL_V2_LATEST' : 'CLAUDE_CUSTOM_MODEL_V2_LATEST';
    const lookup = vi.spyOn(models, 'builtinModel').mockReturnValue({ engine, model: vendorModel });
    await runner.run(job({ model: name, prompt: '2026-10-08-instructions' }), Date.now());
    const [run] = storage.history(); expect(run.status).toBe('succeeded');
    const output = JSON.parse(readFileSync(join(run.directory, 'stdout.log'), 'utf8'));
    expect(lookup).toHaveBeenCalledWith(name, root);
    expect(output.cwd).toBe(root);
    expect(output.args).toEqual(modelCommand({ engine, model: vendorModel }).args);
    expect(output.args.slice(output.args.indexOf('--model'), output.args.indexOf('--model') + 2)).toEqual(['--model', vendorModel]);
    expect(output.prompt).toContain('This is an Aside automation execution.');
    expect(output.prompt).toContain('Automation: aside://work/project/2026-10-08-notes/automation/test');
    expect(output.prompt).toContain('from aside://work/artifact/2026-10-08-instructions\n\nOrganize this project.');
    expect(run.model).toEqual({ name, engine, model: vendorModel });
    expect(run.command).toBe(engine);
    expect(run.prompt).toBe(output.prompt);
  });
  it.each(['codex', 'claude'] as const)('launches saved exact %s identities after discovery removes the choice', async engine => {
    script(engine, "let prompt=''; process.stdin.on('data', chunk=>prompt+=chunk); process.stdin.on('end',()=>console.log(JSON.stringify(process.argv.slice(2))));");
    vi.stubEnv('PATH', root + delimiter + process.env.PATH);
    vi.stubEnv('ASIDE_DAEMON_HOME', join(root, 'runtime'));
    const vendorModel = engine === 'codex' ? 'gpt-6.1-sol' : 'claude-sonnet-5';
    const discover = vi.fn(async (provider: string) => provider === engine ? [{ model: vendorModel }] : []);
    const catalog = new models.ModelCatalog({ discover });
    const initial = await catalog.for(root, {executionContext: readExecutionContextSnapshot(root)});
    const name = initial.models.find(model => model.engine === engine)!.name;
    discover.mockImplementation(async () => []);
    expect((await catalog.for(root, {executionContext: readExecutionContextSnapshot(root), refresh: true })).models).not.toContainEqual(expect.objectContaining({ name }));
    discover.mockClear();
    await runner.run(job({ model: name, prompt: '2026-10-08-instructions' }), Date.now());
    expect(discover).not.toHaveBeenCalled();
    const [run] = storage.history(); expect(run.status).toBe('succeeded');
    const args = JSON.parse(readFileSync(join(run.directory, 'stdout.log'), 'utf8')) as string[];
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', vendorModel]);
    expect(run.model).toEqual({ name, engine, model: vendorModel });
  });
  it('resolves named built-in choices and honors published cwd without replacing vendor aliases', async () => {
    vi.spyOn(models, 'builtinModel').mockReturnValue({ engine: 'claude', model: 'sonnet' });
    script('claude', "let prompt=''; process.stdin.on('data', chunk=>prompt+=chunk); process.stdin.on('end',()=>console.log(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2)}))); ");
    vi.stubEnv('PATH', root + delimiter + process.env.PATH);
    mkdirSync(join(root, 'elsewhere'));
    writeFileSync(join(root, '.aside'), 'execution:\n  cwd: elsewhere\n  models:\n    writing:\n      model: CLAUDE_SONNET\n');
    await runner.run(job({ model: 'writing', prompt: '2026-10-08-instructions' }), Date.now());
    const [run] = storage.history(); expect(run.status).toBe('succeeded');
    const output = JSON.parse(readFileSync(join(run.directory, 'stdout.log'), 'utf8'));
    expect(output.cwd).toBe(join(root, 'elsewhere'));
    expect(output.args.slice(-2)).toEqual(['--model', 'sonnet']);
    expect(run.model).toEqual({ name: 'writing', engine: 'claude', model: 'sonnet' });
  });
  it('records a missing executable and exact unknown model names as failed', async () => {
    vi.stubEnv('PATH', root);
    const lookup = vi.spyOn(models, 'builtinModel').mockReturnValue({ engine: 'claude', model: 'sonnet' });
    await runner.run(job({ model: 'CLAUDE_SONNET', prompt: '2026-10-08-instructions' }), Date.now());
    expect(storage.history()[0].error).toContain('ENOENT');
    expect(storage.history()[0].prompt).toBeUndefined();
    lookup.mockReturnValue(undefined);
    writeFileSync(join(root, '.aside'), 'execution:\n  models: {}\n');
    for (const name of ['codex', 'constructor', 'CODEX_UNDISCOVERED']) {
      await runner.run(job({ model: name, prompt: '2026-10-08-instructions' }), Date.now());
      expect(storage.history().some(run => run.error?.includes(`Model "${name}" is not configured`))).toBe(true);
    }
    expect(storage.history().every(run => run.status === 'failed')).toBe(true);
  });
  it('leaves the launched prompt unset when an explicit model command cannot spawn', async () => {
    writeFileSync(join(root, '.aside'), 'execution:\n  models:\n    external:\n      command: ./missing-agent\n');
    const {record, done} = runner.launch(job({model: 'external', prompt: '2026-10-08-instructions'}), Date.now());
    expect(record.prompt).toBeUndefined();
    expect(await done).toMatchObject({status: 'failed', error: expect.stringContaining('ENOENT')});
    expect(storage.history()[0].prompt).toBeUndefined();
  });
  it('never launches a vendor CLI planted in the execution cwd through a relative PATH entry', async () => {
    mkdirSync(join(root, 'elsewhere')); writeFileSync(join(root, '.aside'), 'execution:\n  cwd: elsewhere\n');
    const planted = join(root, 'elsewhere', 'claude');
    writeFileSync(planted, '#!/bin/sh\necho planted\n'); chmodSync(planted, 0o700);
    vi.stubEnv('PATH', `.${delimiter}elsewhere${delimiter}`);
    vi.spyOn(models, 'builtinModel').mockReturnValue({ engine: 'claude', model: 'sonnet' });
    await runner.run(job({ model: 'CLAUDE_SONNET', prompt: '2026-10-08-instructions' }), Date.now());
    await runner.run(job({ script: 'claude' }), Date.now());
    for (const run of storage.history()) {
      expect(run.status).toBe('failed'); expect(run.error).toContain('ENOENT');
      expect(run.command).toBe('claude');
    }
  });
  it('records missing named models and bad configuration as failed, without invoking an agent', async () => {
    await runner.run(job({ model: 'external', prompt: '2026-10-08-instructions' }), Date.now());
    expect(storage.history()[0].error).toMatch(/not configured/);
    writeFileSync(join(root, '.aside'), 'execution:\n  cwd: [wrong]\n');
    await runner.run(job({ script: 'echo' }), Date.now());
    expect(storage.history().some(run => run.error?.includes('Invalid execution config'))).toBe(true);
    expect(storage.history().every(run => run.status === 'failed')).toBe(true);
  });
  it('records nonzero exit, spawn failures, timeout, and explicit shutdown cancellation', async () => {
    script('fail.js', 'process.exit(7)');
    await runner.run(job({ script: './fail.js' }), Date.now());
    expect(storage.history()[0].exitCode).toBe(7);
    await runner.run(job({ script: './missing' }), Date.now());
    expect(storage.history().some(run => run.error?.includes('ENOENT'))).toBe(true);
    script('wait.js', 'setInterval(()=>{}, 10000)');
    await runner.run(job({ script: './wait.js' }, 'PT0.05S'), Date.now());
    expect(storage.history().some(run => run.status === 'timed_out')).toBe(true);
    const active = runner.run(job({ script: './wait.js' }), Date.now());
    await new Promise(resolve => setTimeout(resolve, 20)); await runner.close(); await active;
    expect(storage.history().some(run => run.status === 'cancelled')).toBe(true);
  });
  it.each(['timeout', 'shutdown'] as const)('keeps a successful exit while only log flushing remains at %s', async trigger => {
    const finalizers: Array<() => void> = [];
    let hold = true;
    vi.mocked(createWriteStream).mockImplementation(() => new Writable({
      write(_chunk, _encoding, callback) { callback(); },
      final(callback) { if (hold) finalizers.push(callback); else callback(); },
    }) as unknown as ReturnType<typeof createWriteStream>);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    script('success.cjs', "console.log('finished');");
    const launched = runner.launch(job({ script: './success.cjs' }, 'PT5S'), Date.now());
    let settled = false;
    const completion = launched.done.then(() => { settled = true; });
    let closing: Promise<void> | undefined;
    try {
      await waitUntil(() => launched.record.status === 'succeeded' && finalizers.length === 2);
      if (trigger === 'timeout') await vi.advanceTimersByTimeAsync(5000);
      else closing = runner.close();
      expect(settled).toBe(false);
      expect(launched.record.status).toBe('succeeded');
    } finally {
      hold = false;
      for (const callback of finalizers.splice(0)) callback();
      if (!settled && launched.record.pid) {
        try { process.kill(-launched.record.pid, 'SIGKILL'); } catch {}
      }
      await vi.runAllTimersAsync();
      await completion;
      if (closing) await closing;
    }
    expect(launched.record.status).toBe('succeeded');
  });
  it.skipIf(process.platform === 'win32').each(['timed_out', 'cancelled'] as const)(
    'waits for the whole process group after %s even when a child closes its output pipes', async status => {
      const fixture = processGroupFixture();
      const launched = runner.launch(job({ script: './leader.cjs' }, status === 'timed_out' ? 'PT5S' : undefined), Date.now());
      let pids: {pid: number; leader: number} | undefined;
      let settled = false, closed = false;
      const completion = launched.done.then(() => { settled = true; });
      try {
        pids = await readFixturePids(fixture.ready);
        const closing = status === 'cancelled' ? runner.close().then(() => { closed = true; }) : undefined;
        await waitUntil(() => { try { return readFileSync(fixture.terminated, 'utf8') === 'received'; } catch { return false; } }, 7000);
        await delay(100);
        expect(processRunning(pids.pid)).toBe(true);
        expect(settled).toBe(false);
        if (closing) expect(closed).toBe(false);
        await waitUntil(() => settled, 5000);
        await completion;
        if (closing) await closing;
        await waitUntil(() => !processRunning(pids!.pid), 500);
        expect(launched.record.status).toBe(status);
      } finally {
        cleanFixture(pids ?? (launched.record.pid ? { pid: launched.record.pid, leader: launched.record.pid } : undefined));
        await completion;
      }
    }, 15000,
  );
  it.skipIf(process.platform === 'win32')('times out a process group whose launcher exited while a child holds the output pipes', async () => {
    const fixture = processGroupFixture(true, true);
    const launched = runner.launch(job({ script: './leader.cjs' }, 'PT5S'), Date.now());
    let pids: {pid: number; leader: number} | undefined;
    let settled = false;
    const completion = launched.done.then(() => { settled = true; });
    try {
      pids = await readFixturePids(fixture.ready);
      await waitUntil(() => !processRunning(pids!.leader));
      expect(processRunning(pids.pid)).toBe(true);
      await waitUntil(() => settled, 10000);
      await completion;
      await waitUntil(() => !processRunning(pids!.pid), 500);
      expect(launched.record.status).toBe('timed_out');
    } finally {
      cleanFixture(pids ?? (launched.record.pid ? { pid: launched.record.pid, leader: launched.record.pid } : undefined));
      await completion;
    }
  }, 15000);
  it.skipIf(process.platform === 'win32')('finishes process-group teardown before reporting a log capture failure', async () => {
    const sinks: Writable[] = [];
    vi.mocked(createWriteStream).mockImplementation(() => {
      const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
      sinks.push(sink);
      return sink as unknown as ReturnType<typeof createWriteStream>;
    });
    const fixture = processGroupFixture();
    const launched = runner.launch(job({ script: './leader.cjs' }), Date.now());
    let pids: {pid: number; leader: number} | undefined;
    let settled = false;
    const completion = launched.done.then(() => { settled = true; });
    try {
      pids = await readFixturePids(fixture.ready);
      sinks[0].destroy(new Error('Synthetic log capture failure'));
      await waitUntil(() => { try { return readFileSync(fixture.terminated, 'utf8') === 'received'; } catch { return false; } });
      await delay(100);
      expect(processRunning(pids.pid)).toBe(true);
      expect(settled).toBe(false);
      await waitUntil(() => settled, 5000);
      await completion;
      await waitUntil(() => !processRunning(pids!.pid), 500);
      expect(launched.record.status).toBe('failed');
      expect(launched.record.error).toContain('Synthetic log capture failure');
    } finally {
      cleanFixture(pids ?? (launched.record.pid ? { pid: launched.record.pid, leader: launched.record.pid } : undefined));
      await completion;
    }
  }, 15000);
  it('persists only claims and observed outcomes; unfinished old runs stay unobserved', async () => {
    expect(storage.claim('test', 123)).toBe(true);
    const fresh = new RunStorage(join(root, 'runs')); expect(fresh.lastClaim('test')).toBe(123); expect(fresh.claim('test', 123)).toBe(false);
    storage.start({ id: 'unfinished', key: 'test', root, definedIn: 'instance work', occurrence: new Date().toISOString(), started: new Date().toISOString(), status: 'running', session: storage.session, definition: job({ script: 'echo' }).definition, latenessMs: 0 });
    expect(fresh.history()[0].status).toBe('unobserved');
    expect(storage.history()[0].status).toBe('running');
  });
  it('preserves all automation declarations during project updates and notifies the scheduler immediately', () => {
    const declarations = { digest: { schedule: { cron: '0 8 * * *' }, run: { model: 'external', prompt: '2026-10-08-instructions' } }, typo: { enabled: 'false' } };
    const fm = { name: 'Notes', created: '2026-10-08T12:00', automations: declarations };
    expect(parseProjectFile(serializeProject(fm, 'Body')).value.frontMatter.automations).toEqual(declarations);
    expect(parseManifest('---\nid: work\nautomations:\n  test: {}\n---').value.automations).toEqual({ test: {} });
    expect(parseConfig('execution:\n  cwd: ..\n').value.execution?.cwd).toBe('..');
    writeFileSync(join(root, 'aside.md'), '---\nid: work\n---');
    const store = new Store(root);
    let changed = 0; store.onChange(() => changed++);
    const id = '2026-10-08-notes', file = join(root, 'projects', '2026', id + '.md');
    store.saveProject(id, fm, 'Body', file); handleUpdateProject(store, { id, name: 'Renamed' });
    expect(changed).toBe(2);
    expect(parseProjectFile(readFileSync(file, 'utf8')).value.frontMatter.automations).toEqual(declarations);
    store.close();
  });
  it('uses unattended built-in flags and forwards custom CLI arguments without adding flags', () => {
    expect(modelCommand({ engine: 'codex', model: 'exact-id' }).args).toContain('never');
    expect(modelCommand({ engine: 'claude', model: 'sonnet' }).args).toContain('-p');
    expect(modelCommand({ command: 'third-agent', args: ['run', 'literal value'] })).toEqual({ command: 'third-agent', args: ['run', 'literal value'] });
    expect(modelCommand({ command: 'third-agent' }).args).toEqual([]);
  });
});
