import { AUTOMATION_PROMPT_MAX_BYTES, AUTOMATION_OUTPUT_MAX_BYTES, AUTOMATION_TERMINATE_TIMEOUT_MS } from '../core/system-config.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { assertArtifactPrompt, automationName, namedModel, timeoutMs, type ResolvedModel } from '../core/automation.js';
import { formatResourceUrl } from '../core/resource-url.js';
import { readLaunchInstructions } from '../source/automation-prompt.js';
import { builtinModel, executablePath, killProcessGroup } from './models.js';
import { delegationIdentity, delegationResourceTarget } from './delegation.js';
import {assertExecutionCwd} from '../runtime/execution-cwd.js';
import {resolveExecutionContext} from '../core/execution-context.js';
import type { ScheduledJob } from './scheduler.js';
import { RunStorage, type RunRecord } from './storage.js';
import { AgentAnswer } from './agent-answer.js';

function launchPrompt(job: ScheduledJob, id: string): string {
  assertArtifactPrompt(id);
  const {instance, delegation} = job;
  const context = delegation
    ? "This is an Aside action delegation. The user has delegated an action to you to complete. A successful exit marks this action done. Follow the user's instructions autonomously."
    : "This is an Aside automation execution. The user scheduled this work to run automatically. Follow the user's instructions autonomously.";
  const projectId = job.definedIn.startsWith('#project/') ? job.definedIn.slice('#project/'.length) : undefined;
  const owner = delegation
    ? `Delegation: ${formatResourceUrl({instance, target: delegationResourceTarget(delegation.id, delegation.action)})}`
    : `Automation: ${formatResourceUrl({instance, target: {kind: 'automation', projectId, name: automationName(job.key)}})}`;
  const source = formatResourceUrl({instance, target: {kind: 'artifact', id}});
  const instructions = readLaunchInstructions(job.root, instance, id);
  const prompt = `${context}

${owner}

The following user instructions are reproduced verbatim from ${source}

${instructions}`;
  if (Buffer.byteLength(prompt) > AUTOMATION_PROMPT_MAX_BYTES) {
    throw new Error(`Launch prompt for ${source} exceeds ${AUTOMATION_PROMPT_MAX_BYTES} bytes including execution context. Shorten the instructions.`);
  }
  return prompt;
}
// Launches resolve exactly as discovery does: explicit paths against the
// execution cwd, bare names on absolute PATH entries only, never the cwd.
function resolveExecutable(command: string, cwd: string): string {
  if (command.includes('/') || command.includes('\\')) return resolve(cwd, command);
  const found = executablePath(command, cwd);
  if (!found) throw new Error(`ENOENT: executable ${JSON.stringify(command)} was not found on an absolute PATH entry`);
  return found;
}
export function modelCommand(model: ResolvedModel): { command: string; args: string[] } {
  if ('command' in model) return { command: model.command, args: [...(model.args ?? [])] };
  const args = model.engine === 'codex'
    ? ['-a', 'never', 'exec', '--sandbox', 'workspace-write', '--skip-git-repo-check', '--json', '-']
    : ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'auto'];
  // Codex consumes stdin for the final '-', so insert flags before that argument.
  const index = model.engine === 'codex' ? args.length - 1 : args.length;
  args.splice(index, 0, '--model', model.model);
  return { command: model.engine, args };
}
export class AutomationRunner {
  private children = new Set<{ child: ChildProcess; cancel: () => void; done: Promise<void> }>();
  private closed = false;
  private runs = new Set<Promise<RunRecord>>();
  constructor(private storage: RunStorage, private changed: () => void = () => {},
    private saveResult?: (instance: string, run: RunRecord, directory: string) => Promise<string | undefined>) {}
  run(job: ScheduledJob, occurrence: number): Promise<void> {
    return this.launch(job, occurrence).done.then(() => {});
  }
  launch(job: ScheduledJob, occurrence: number): {record: RunRecord; directory: string; done: Promise<RunRecord>} {
    if (this.closed) throw new Error('Execution runner is closed.');
    const record: RunRecord = { id: randomUUID(), key: job.key, root: job.root, definedIn: job.definedIn,
      occurrence: new Date(occurrence).toISOString(), started: new Date().toISOString(), status: 'running', session: this.storage.session,
      definition: job.definition, latenessMs: Math.max(0, Date.now() - occurrence), ...delegationIdentity(job.delegation) };
    const outputDir = this.storage.start(record);
    this.changed();
    const work = this.runObserved(job, record, outputDir);
    this.runs.add(work);
    void work.finally(() => this.runs.delete(work)).catch(() => {});
    return {record, directory: outputDir, done: work};
  }
  private async runObserved(job: ScheduledJob, run: RunRecord, outputDir: string): Promise<RunRecord> {
    const instance = job.instance;
    try {
      const { config, cwd } = resolveExecutionContext(job.executionContext);
      assertExecutionCwd(cwd);
      run.cwd = cwd;
      let command: string, args: string[], prompt: string | undefined;
      if ('script' in job.definition.run) {
        command = job.definition.run.script;
        args = job.definition.run.args ?? [];
      } else {
        const selection = job.definition.run.model;
        const named = namedModel(config, selection);
        const model = named && 'command' in named ? named : builtinModel(named?.model ?? selection, job.root);
        if (!model) throw new Error(`Model ${JSON.stringify(selection)} is not configured in ${join(job.root, '.aside')} or has no recorded built-in identity`);
        run.model = { name: selection, ...model };
        ({ command, args } = modelCommand(model));
        prompt = launchPrompt(job, job.definition.run.prompt);
      }
      // The record keeps the declared command; the launch uses its resolution.
      run.command = command; run.args = args;
      const executable = resolveExecutable(command, cwd);
      this.storage.save(run);
      await this.execute(run, outputDir, executable, args, cwd, prompt, timeoutMs(job.definition.timeout));
    } catch (error) { run.status = 'failed'; run.error = (error as Error).message; }
    run.finished = new Date().toISOString();
    // Persist the observed exit before the host writes anything. Retention
    // must leave the run and its logs alone until that write is acknowledged.
    this.storage.save(run);
    if (this.saveResult && !job.delegation && run.definition.resultProjects?.length && !run.resultError) {
      const release = this.storage.protect(run);
      try {
        try { run.resultEntryId = await this.saveResult(instance, run, outputDir); }
        catch (error) { run.resultError = (error as Error).message; }
        this.storage.save(run);
      } finally { release(); }
    }
    this.storage.prune(job.key); this.changed();
    return run;
  }
  private async execute(run: RunRecord, directory: string, command: string, args: string[], cwd: string, prompt: string | undefined, timeout: number): Promise<void> {
    const child = spawn(command, args, { cwd, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    // A failed spawn can return a child without a PID and emit an error later.
    // Only expose instructions in run history once a process actually started.
    if (child.pid !== undefined && prompt !== undefined) run.prompt = prompt;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let termination: Promise<void> | undefined;
    const groupAlive = () => {
      if (!child.pid) return false;
      if (process.platform === 'win32') return child.exitCode === null && child.signalCode === null;
      try { process.kill(-child.pid, 0); return true; }
      catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
    };
    const stop = (status: 'cancelled' | 'timed_out') => {
      if (termination || (run.status !== 'running' && !groupAlive())) return;
      run.status = status;
      termination = new Promise<void>(resolveTermination => {
        const finish = () => {
          clearTimeout(killTimer); child.removeListener('close', closed);
          killProcessGroup(child, 'SIGKILL'); resolveTermination();
        };
        const closed = () => { if (!groupAlive()) finish(); };
        killProcessGroup(child, 'SIGTERM');
        // A leader can exit while descendants keep running with redirected
        // output. Keep escalation alive until the group is gone or grace ends.
        const killTimer = setTimeout(finish, AUTOMATION_TERMINATE_TIMEOUT_MS);
        child.once('close', closed);
        closed();
      });
    };
    const answer = run.definition.resultProjects?.length && run.model && 'engine' in run.model
      ? new AgentAnswer(run.model.engine) : undefined;
    const output = (stream: NodeJS.ReadableStream, name: 'stdout' | 'stderr') => {
      let bytes = 0;
      const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        if (name === 'stdout') answer?.write(chunk);
        const remaining = AUTOMATION_OUTPUT_MAX_BYTES - bytes;
        if (remaining > 0) this.push(chunk.subarray(0, remaining));
        if (remaining >= 0 && chunk.length > remaining) (run.truncated ??= []).push(name);
        bytes += chunk.length; callback();
      } });
      return pipeline(stream, limit, createWriteStream(join(directory, name + '.log'), { mode: 0o600 })).catch(error => { stop('cancelled'); throw error; });
    };
    const streams = [output(child.stdout!, 'stdout'), output(child.stderr!, 'stderr')];
    // Consume logging failures immediately, then await all results below.
    for (const work of streams) void work.catch(() => {});
    let inputError: Error | undefined;
    child.stdin!.on('error', error => {inputError = error;});
    child.stdin!.end(prompt);
    const done = new Promise<void>(resolveDone => {
      child.once('spawn', () => { run.pid = child.pid; this.storage.save(run); });
      child.once('error', error => { run.status = 'failed'; run.error = error.message; });
      child.once('close', (code, signal) => {
        run.exitCode = code; run.signal = signal;
        if (run.status === 'running') run.status = code === 0 ? 'succeeded' : 'failed';
        resolveDone();
      });
    });
    const active = { child, cancel: () => stop('cancelled'), done };
    this.children.add(active);
    timer = setTimeout(() => stop('timed_out'), timeout); timer.unref?.();
    try {
      await done;
      for (const result of await Promise.allSettled(streams)) {
        if (result.status === 'rejected') throw result.reason;
      }
      // A short-lived command can exit zero while a large prompt is still
      // being written. Never complete a delegation after a failed delivery.
      if (prompt && run.status === 'succeeded' && (inputError || !child.stdin!.writableFinished)) {
        throw new Error(`Could not send the full agent prompt: ${inputError?.message ?? 'stdin closed early'}`);
      }
      if (answer && run.status === 'succeeded') {
        try {
          const {text, truncated} = answer.finish();
          if (truncated) (run.truncated ??= []).push('answer');
          if (text.trim()) await writeFile(join(directory, 'answer.md'), text, {mode: 0o600, flag: 'wx'});
        } catch (error) { run.resultError = (error as Error).message; }
      }
    } finally {
      clearTimeout(timer);
      if (termination) await termination;
      this.children.delete(active);
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    const children = [...this.children];
    for (const active of children) active.cancel();
    await Promise.allSettled([...this.runs]);
  }
}
