import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunRecord } from '../src/automation/storage.js';
import { timelineResult } from '../src/automation/timeline.js';
import { validateEntryContent } from '../src/mcp/tools/entry-file.js';

let directory: string;
const project = '2026-10-08-inbox';
const occurrence = '2026-10-08T12:00:00.000Z';
const agent = { model: 'CODEX_TEST', prompt: '2026-10-08-instructions' };
function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {id: 'test', key: JSON.stringify([directory, 'instance work', 'digest']), root: directory,
    definedIn: 'instance work', occurrence, started: occurrence, finished: occurrence, latenessMs: 0,
    session: 'test', status: 'succeeded', exitCode: 0,
    definition: {schedule: {at: occurrence}, resultProjects: [project], run: {script: 'report'}}, ...overrides};
}
function agentRun(overrides: Partial<RunRecord> = {}) {
  return run({model: {name: agent.model, engine: 'codex', model: 'test'},
    definition: {...run().definition, run: agent}, ...overrides});
}
function log(file: string, content: string) { writeFileSync(join(directory, file), content); }
beforeEach(() => { directory = mkdtempSync('/tmp/aside-timeline-'); });
afterEach(() => rmSync(directory, {recursive: true, force: true}));

describe('automation timeline entries', () => {
  it('saves only command stdout, byte for byte, and names both the owner and occurrence', () => {
    log('stdout.log', '  # result\r\n');
    log('stderr.log', 'progress');
    const result = timelineResult(run({definedIn: '#project/' + project}), directory)!;
    expect(result.description).toBe(`${project}/digest — ${occurrence} — Command succeeded (exit 0)`);
    expect(result.files).toEqual([{name: 'stdout.txt', content: Buffer.from('  # result\r\n')}]);
    expect(result.body('2026-10-08-files')).toBe(`> [!NOTE]
> **Automation ${project}/digest** (command, succeeded)
>
> Aside recorded exit code 0.
>
> [stdout.txt](aside:/artifact/2026-10-08-files/stdout.txt)`);
  });

  it('inlines a successful agent answer outside the alert, never its event stream', () => {
    log('answer.md', '**Summary**\n\n---\n```entry\nexample\n```');
    log('stdout.log', 'raw events');
    const result = timelineResult(agentRun(), directory)!;
    expect(result.description).toBe(`instance/digest — ${occurrence} — Agent succeeded (exit 0)`);
    expect(result.body()).toContain('> **Automation instance/digest** (agent, succeeded)');
    expect(result.body()).toContain('\n\n**Summary**\n\n ---\n```entry');
    expect(() => validateEntryContent(result.body())).not.toThrow();
    expect(result.body()).not.toContain('raw events');
    expect(result.files).toHaveLength(0);
  });

  it('treats a custom agent CLI as an agent with literal output', () => {
    log('stdout.log', '# plain');
    const result = timelineResult(agentRun({model: {name: 'custom', command: 'run'}}), directory)!;
    expect(result.body('2026-10-08-files')).toContain('(agent, succeeded)');
    expect(result.body('2026-10-08-files')).not.toContain('# plain');
    expect(result.files[0].name).toBe('stdout.txt');
  });

  it.each([run, agentRun])('keeps failed runs literal and labels only truncated streams', makeRun => {
    log('answer.md', 'do not use');
    log('stderr.log', 'error detail');
    log('stdout.log', 'partial log');
    const result = timelineResult(makeRun({status: 'failed', exitCode: 1, truncated: ['stderr']}), directory)!;
    expect(result.description).toContain('failed (exit 1)');
    expect(result.files.map(file => file.name)).toEqual(['stderr.txt', 'stdout.txt']);
    const body = result.body('2026-10-08-files');
    expect(body).toContain('> [!WARNING]');
    expect(body).toContain('Aside recorded exit code 1.');
    expect(body).toContain('[stderr.txt](aside:/artifact/2026-10-08-files/stderr.txt) — Aside retained only the first 10 MiB.');
    expect(body).toMatch(/\[stdout.txt\]\(aside:\/artifact\/2026-10-08-files\/stdout.txt\)$/);
    expect(body).not.toMatch(/do not use|error detail|partial log/);
  });

  it('skips empty successes and explains silent failures without creating a file', () => {
    log('stdout.log', ' \n');
    log('stderr.log', 'progress');
    expect(timelineResult(run(), directory)).toBeUndefined();
    expect(timelineResult(agentRun(), directory)).toBeUndefined();
    log('stderr.log', '  ');
    const result = timelineResult(run({status: 'failed', exitCode: 1}), directory)!;
    expect(result.files).toEqual([]);
    expect(result.body()).toContain('Aside recorded exit code 1. No stdout or stderr was captured.');
  });

  it('links a launch diagnostic without rendering its text as Markdown', () => {
    const result = timelineResult(agentRun({status: 'failed', exitCode: -2, error: '<launcher error>'}), directory)!;
    expect(result.description).toContain('Agent failed to start');
    expect(result.files).toEqual([{name: 'diagnostic.txt', content: Buffer.from('<launcher error>')}]);
    expect(result.body('2026-10-08-files')).toContain('[diagnostic.txt](aside:/artifact/2026-10-08-files/diagnostic.txt)');
    expect(result.body('2026-10-08-files')).not.toContain('<launcher error>');
  });

  it.each([['timed_out', 'timed out'], ['cancelled', 'cancelled'], ['failed', 'failed (SIGTERM)']] as const)(
    'preserves the observed %s outcome and available output', (status, expected) => {
      log('stdout.log', 'unfinished');
      const result = timelineResult(run({status, signal: 'SIGTERM', exitCode: null}), directory)!;
      expect(result.description).toContain('Command ' + expected);
      expect(result.body('2026-10-08-files')).toContain('[!WARNING]');
      expect(result.files[0].name).toBe('stdout.txt');
    });

  it.each(['timed_out', 'cancelled'] as const)('keeps a real exit code when a %s process handles SIGTERM', status => {
    const result = timelineResult(run({status, exitCode: 1}), directory)!;
    expect(result.description).toContain((status === 'timed_out' ? 'timed out' : 'cancelled') + ' (exit 1)');
    expect(result.body()).toContain('The process returned exit code 1.');
    expect(result.body()).toContain('[!WARNING]');
  });

  it('keeps names on one line and escapes Markdown in the alert', () => {
    const result = timelineResult(run({key: 'break**\n> [!TIP]', status: 'failed', exitCode: 1}), directory)!;
    expect(result.body()).toContain('break\\*\\* \\> \\[!TIP\\]');
    expect(result.description).not.toContain('\n');
  });

  it('ignores disabled capture and rejects a symlink in place of output', () => {
    symlinkSync('/dev/null', join(directory, 'stdout.log'));
    for (const resultProjects of [undefined, []]) {
      expect(timelineResult(run({definition: {...run().definition, resultProjects}}), directory)).toBeUndefined();
    }
    expect(() => timelineResult(run(), directory)).toThrow(/Symlinks/);
  });
});
