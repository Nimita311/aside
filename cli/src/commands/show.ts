import { resolve } from 'node:path';
import { publishResult } from './output.js';
import { parseCommand, type CommandInput, type ParsedCommand } from './options.js';
import { resolveDataDir } from './mcp.js';
import { InstancePathError } from '../core/instance.js';
import {parseShowSource, parseShowTarget, type ShowTarget} from './show-target.js';
import {resolveInstanceAddress, type AvailableInstance} from '../core/catalogue.js';
import { openBrowser } from '../web/locate.js';
import { DaemonClient } from '../daemon/client.js';
import type { ShowResult } from '../daemon/host.js';

export interface ShowContext {
  cwd?: string;
  client?: () => Pick<DaemonClient, 'request' | 'close'>;
  open?: typeof openBrowser;
  out?: (line: string) => void;
}

async function targetInstance(target: ShowTarget, options: ParsedCommand, cwd: string,
  client: Pick<DaemonClient, 'request'>): Promise<string> {
  const directory = options.get('--dir');
  const workspace = resolveDataDir(cwd, options);
  if (workspace.invalidDir) throw new InstancePathError(`Not an aside instance (no aside.md manifest): ${workspace.invalidDir}`);
  if (!target.instanceId && workspace.dataDir) return workspace.dataDir;
  const instances = await client.request<AvailableInstance[]>('instances', {paths: workspace.candidates}, {read: true});
  if (target.instanceId && directory !== undefined) {
    const instance = instances.find(instance => instance.path === workspace.dataDir);
    if (instance?.error) throw new Error(instance.error);
    if (instance?.id !== target.instanceId && instance?.alias !== target.instanceId) throw new Error(`The URL names instance "${target.instanceId}", but --dir selects "${instance?.id}".`);
    return workspace.dataDir!;
  }
  if (target.instanceId) {
    const instance = resolveInstanceAddress(instances, target.instanceId);
    if (!instance) throw new Error(`Instance "${target.instanceId}" is unavailable. Use aside show to choose its directory, or pass --dir <path>.`);
    if (instance.error) throw new Error(instance.error);
    return instance.path;
  }
  if (instances.length === 1) {
    if (instances[0].error) throw new Error(instances[0].error);
    return instances[0].path;
  }
  const choices = instances.map(instance => `  ${instance.name || instance.id || 'Instance'}: ${instance.path}`).join('\n');
  throw new Error(`Cannot choose an instance for this URL. Pass --dir <path> or use an aside:// URL.${choices ? `\nInstances:\n${choices}` : '\nUse aside show to open the instance selector.'}`);
}

export async function runShow(args: CommandInput, context: ShowContext = {}): Promise<void> {
  const options = parseCommand('show', args);
  if (options.helpText) { (context.out ?? console.log)(options.helpText); return; }
  const rawTarget = options.get('target');
  const source = options.get('--source');
  const printUrl = options.has('--url');
  if (rawTarget === undefined && source === undefined && options.has('--dir') && !printUrl) options.fail('--dir requires a URL target, --source, or --url. Run aside show for the instance selector.');
  let target: ShowTarget | undefined;
  if (rawTarget !== undefined) {
    try { target = parseShowTarget(rawTarget); }
    catch (error) { options.fail((error as Error).message); }
  } else if (printUrl && options.has('--dir')) {
    target = { args: {} };
  }
  if (source !== undefined) {
    let targetSource = source;
    try { targetSource = parseShowSource(source); }
    catch (error) { options.fail((error as Error).message); }
    if (target?.args.source !== undefined || target?.args.url && new URL(target.args.url).searchParams.has('source')) options.fail('Pass source in the URL or --source, not both.');
    target ??= { args: {} };
    target.args.source = targetSource;
  }
  const cwd = context.cwd ?? process.cwd();
  const appDir = options.get('--app-dir');
  const client = (context.client ?? (() => new DaemonClient()))();
  try {
    let result: ShowResult;
    if (target) {
      const instance = await targetInstance(target, options, cwd, client);
      const params = { instance, args: target.args, ...(appDir ? { appDir: resolve(cwd, appDir) } : {}) };
      result = printUrl
        ? await client.request<ShowResult>('show', params, { read: true })
        : await client.request<ShowResult>('show', params);
    } else {
      result = await client.request<ShowResult>('serve', { ...(appDir ? { appDir: resolve(cwd, appDir) } : {}) });
    }
    const url = result.url ?? `http://localhost:${result.port}/${result.route}`;
    if (!printUrl && !(await (context.open ?? openBrowser)(url)))
      throw new Error(`Could not open the browser. Open this URL manually: ${url}`);
    publishResult('show', { url, reused_tab: false }, printUrl ? url : `Opened browser: ${url}`, options.has('--json'), context.out ?? console.log);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    error.message = error.message.replace(/\nHint: query \w+[^\n]*/g, '\nCheck the URL and instance directory. Use aside show to open the selector.');
    throw error;
  } finally {
    client.close();
  }
}
