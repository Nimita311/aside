import {realpathSync} from 'node:fs';
import {isAbsolute, posix, relative, resolve, sep} from 'node:path';
import {artifactAttachmentRelativePath, artifactHandle, parseArtifactHandle} from '../core/artifact-reference.js';
import {instanceAlias} from '../core/catalogue.js';
import {extractContentReferences, parseContentHandle, parseFileReference, type ContentReference} from '../core/content-reference.js';
import {isInstanceId} from '../core/identity.js';
import {MANIFEST_FILE} from '../core/instance.js';
import {assertManagedPath, isInside} from '../core/managed-path.js';
import {entityKey, safeDecode} from '../core/record-reference.js';
import {projectionId, resolveProjection} from '../core/recurrence.js';
import type {ParseIssue} from '../core/types.js';
import type {DeletionCheck} from '../graphql/delete-record.js';
import type {BacklinkRequestOptions, BacklinkTarget, ManagedBacklink, ManagedBacklinkObservation} from '../graphql/managed-backlinks.js';
import type {SourceRecordKind} from '../source/source-health.js';
import type {Store} from '../source/store.js';

const ENTRY_ID = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;

function recordPath(store: Store, kind: SourceRecordKind, id: string): string | undefined {
  switch (kind) {
    case 'entry': return store.getEntryFile(id);
    case 'project': return store.getProjectFile(id);
    case 'action': return store.getActionFile(id);
    case 'artifact': return store.getArtifactFile(id);
  }
}

// Sidebar targets are direct handles or native routes. Only the navigational
// positions carry references; a literal search or raw label is presentation.
function sidebarReferences(value: string, addresses: ReadonlySet<string>, resolveFileAlias: (path: string) => string | undefined): ContentReference[] {
  const direct = parseContentHandle(value);
  if (direct) return [direct];
  const native = /^aside:\/\/([^/?#]+)\/([^?#]*)(?:\?([^#]*))?$/.exec(value);
  if (!native || !addresses.has(native[1])) return [];
  const route = native[2].split('/');
  const [head, id] = route;
  const references: ContentReference[] = [];
  const focused = id && (head === 'project' || head === 'action' || head === 'entry');
  const tail = (focused ? route.slice(2) : route).map(safeDecode);
  const jump = tail.length === 1 && ENTRY_ID.test(tail[0]);
  const document = tail[0] === 'artifact' && (tail.length === 2 || tail.length === 3)
    || tail[0] === 'asset' && tail.length > 1;
  const detail = tail.length === 1 && tail[0] === 'detail';
  const date = tail[0] === 'date' && (tail.length === 2 || tail.length === 3);
  const plain = focused ? tail.length === 0 : native[2] === '';
  if (!(plain || document || ((!focused || head !== 'entry') && (jump || detail || date)))) return [];
  if (focused) references.push({kind: head, id: safeDecode(id)});
  if (jump) references.push({kind: 'entry', id: tail[0]});
  if (tail[0] === 'artifact' && (tail.length === 2 || tail.length === 3)) {
    references.push({kind: 'artifact', id: tail[1], filename: tail[2]});
  }
  if (tail[0] === 'asset' && tail.length > 1) {
    const path = tail.slice(1).flatMap(segment => segment.split('/')).map(encodeURIComponent).join('/');
    const asset = parseFileReference(MANIFEST_FILE, `./${path}`, resolveFileAlias);
    if (asset) references.push(asset);
  }
  const source = new URLSearchParams(native[3]).get('source');
  const attachment = source && parseArtifactHandle(source);
  if (attachment && attachment.filename !== undefined) references.push({kind: 'artifact', ...attachment});
  return references;
}

function promptArtifact(run: unknown): string | undefined {
  if (!run || typeof run !== 'object' || !('prompt' in run) || typeof run.prompt !== 'string') return;
  const ref = parseArtifactHandle(run.prompt);
  if (ref?.filename === undefined) return ref?.id;
}

function hiddenReference(issue: ParseIssue, kind: SourceRecordKind): boolean {
  if (issue.code === 'duplicate_record_id') return true;
  if (issue.code === 'invalid_webapp_config' || issue.code === 'invalid_webapp_sidebar') return true;
  if (issue.code === 'not_a_mapping' && issue.file?.endsWith('.md')) return true;
  if (kind === 'artifact' && (issue.code === 'invalid_automation' || issue.code === 'invalid_delegation')) return true;
  if (kind === 'action' && issue.code === 'invalid_occurrence') return true;
  if (issue.code !== 'wrong_type' && issue.code !== 'dropped_item') return false;
  const field = issue.field;
  return kind === 'action' && field === 'actions'
    || kind === 'project' && (field === 'projects' || field === 'related_projects' || field === 'related_projects.project');
}

export function collectDeletionBacklinks(store: Store, kind: SourceRecordKind, id: string, options: BacklinkRequestOptions): DeletionCheck {
  const {handle, found, backlinks, issue} = collectManagedBacklinks(store, {kind, id}, {...options, deletingRecord: true});
  const blocker = issue ?? (found ? undefined : `Saved record ${handle} was not found.`);
  return {id, handle, backlinks, ...(blocker ? {blocker} : {})};
}

// Look up alternate file spellings only where they could refer to this target.
// Native realpath preserves distinct names on case-sensitive volumes and
// discovers the actual directory-entry spelling on case-insensitive volumes.
function fileAliasResolver(root: string, roots: readonly string[], targetPath: string | undefined, attachmentDirectory: string | undefined,
  report: (message: string) => void): (path: string) => string | undefined {
  const key = (path: string) => path.normalize('NFC').toLowerCase();
  const targetKey = targetPath && key(targetPath);
  const attachmentKey = attachmentDirectory && key(attachmentDirectory);
  const rootParts = roots.map(path => path.split(sep));
  const cache = new Map<string, string | undefined>();
  let physicalRoot: string | undefined;
  return path => {
    const absolute = isAbsolute(path);
    const parts = path.split(absolute ? sep : '/');
    const prefix = absolute ? rootParts.find(root => parts.length > root.length
      && root.every((part, index) => key(part) === key(parts[index]))) : [];
    if (prefix === undefined) return;
    const candidate = parts.slice(prefix.length).join('/');
    if (!absolute && candidate === targetPath) return;
    if (key(candidate) !== targetKey && key(posix.dirname(candidate)) !== attachmentKey) return;
    if (cache.has(path)) return cache.get(path);
    try {
      physicalRoot ??= realpathSync.native(root);
      if (absolute && realpathSync.native(parts.slice(0, prefix.length).join(sep)) !== physicalRoot) return;
      const managed = assertManagedPath(root, resolve(root, candidate), 'file');
      const physical = realpathSync.native(managed);
      if (isInside(physicalRoot, physical)) cache.set(path, relative(physicalRoot, physical).split(sep).join('/'));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'EINVAL'].includes(code ?? '')) {
        report(`Incoming references could not be fully checked for file path ${path}.`);
      }
    }
    if (!cache.has(path)) cache.set(path, undefined);
    return cache.get(path);
  };
}

export function collectManagedBacklinks(store: Store, {kind, id, filename}: BacklinkTarget,
  options: BacklinkRequestOptions & {includeAttachments?: boolean; deletingRecord?: boolean},
): ManagedBacklinkObservation {
  options.check();
  const root = store.getDataDir();
  const ownerHandle = entityKey(kind, id);
  const handle = filename === undefined ? ownerHandle : artifactHandle(id, filename);
  const target = recordPath(store, kind, id);
  const attachment = filename === undefined || !target ? undefined : store.getAttachmentFiles(id).find(file => file.filename === filename);
  const found = !!target && (filename === undefined || !!attachment?.path && !attachment.error);
  const base = (file: string) => relative(root, file).split(sep).join('/');
  const targetPath = target ? base(target) : undefined;
  const referenceRoots = store.getReferenceRoots();
  const instance = store.getInstance();
  const instanceId = instance?.manifest.id ?? '';
  const health = store.getSourceHealth();
  const uncertain = health.issue ?? health.issues.find(issue => hiddenReference(issue, kind));
  let issue = uncertain
    ? `Incoming references could not be fully checked${uncertain.file ? ` in ${uncertain.file}` : ''}. ${uncertain.message}`
    : undefined;
  const report = (message: string) => {issue ??= message;};
  if (!health.complete) report('Incoming references could not be fully checked.');
  if (!instance || !isInstanceId(instanceId)) report('A valid instance ID in aside.md is required to check incoming references.');
  if (attachment?.error) report(`Attachment ${handle} cannot be resolved. ${attachment.error}`);
  if (kind === 'artifact' && (filename !== undefined || options.includeAttachments || options.deletingRecord)) {
    const inventory = store.getRecordIssues(kind, id).find(known => known.code === 'artifact_attachment_index_error');
    if (inventory) report(inventory.message);
  }
  let attachmentPath: string | undefined, attachmentDirectory: string | undefined;
  if (kind === 'artifact') {
    if (filename !== undefined) attachmentPath = artifactAttachmentRelativePath(id, filename);
    else if (options.includeAttachments || options.deletingRecord) {
      try {attachmentDirectory = posix.dirname(artifactAttachmentRelativePath(id, 'attachment'));}
      catch { /* An invalid ID has no managed attachments. */ }
    }
  }
  const resolveFileAlias = fileAliasResolver(root, referenceRoots, filename === undefined ? targetPath : attachmentPath, attachmentDirectory, report);

  type Source = Pick<ManagedBacklink, 'sourceKind' | 'handle' | 'filePath'>;
  const backlinks = new Map<string, ManagedBacklink>();
  const add = (source: Source, field: string, targetHandle = handle) => {
    if (source.handle === targetHandle) return;
    const key = JSON.stringify([source.handle, field, targetHandle]);
    backlinks.set(key, {...source, field, targetHandle});
  };
  const check = () => {
    options.signal.throwIfAborted();
    options.check();
  };
  const sources = (sourceKind: SourceRecordKind, sourceId: string): Source | undefined => {
    check();
    const sourceHandle = entityKey(sourceKind, sourceId);
    if (options.deletingRecord && sourceHandle === ownerHandle) return;
    const file = recordPath(store, sourceKind, sourceId);
    if (!file) {
      report(`Incoming references could not be fully checked because ${sourceHandle} has no published source file.`);
      return;
    }
    return {sourceKind, handle: sourceHandle, filePath: file};
  };

  const occurrence = kind === 'action' && !store.getRecordIssues(kind, id).some(issue => issue.code === 'invalid_occurrence')
    ? store.getAction(id)?.frontMatter.occurrence : undefined;
  let actionAlias: string | undefined;
  if (occurrence) {
    try {actionAlias = projectionId(occurrence);}
    catch {report(`Incoming references could not be fully checked because ${handle} has an invalid occurrence identity.`);}
  }
  const projectionPrefix = options.deletingRecord && kind === 'action' && target ? `~${encodeURIComponent(id)}@` : undefined;
  const match = (source: Source, field: string, ref: ContentReference) => {
    if (ref.kind !== kind) return;
    if (ref.id !== id) {
      if (ref.id === actionAlias && source.handle === ownerHandle) return;
      if (ref.filePath === undefined && (ref.id === actionAlias || projectionPrefix && ref.id.startsWith(projectionPrefix)
        && resolveProjection(store.getActions(), ref.id)?.frontMatter.occurrence?.template === id)) {
        add(source, field, entityKey(kind, ref.id));
      }
      return;
    }
    if (ref.filename !== undefined) {
      if (kind !== 'artifact' || (filename === undefined
        ? !options.includeAttachments && !options.deletingRecord
        : filename !== ref.filename)) return;
      try {
        const expected = artifactAttachmentRelativePath(id, ref.filename);
        if (ref.filePath === undefined || expected === ref.filePath) add(source, field, artifactHandle(id, ref.filename));
      } catch { /* An invalid name has no managed destination. */ }
    } else if (filename === undefined && (ref.filePath === undefined || ref.filePath === targetPath)) {
      add(source, field);
    }
  };
  const markdown = (source: Source, body: string) => {
    for (const ref of extractContentReferences(body, base(source.filePath), referenceRoots, resolveFileAlias)) {
      check();
      match(source, source.sourceKind === 'entry' ? 'content' : 'body', ref);
    }
  };
  const automations = (source: Source, declarations: Record<string, unknown> | undefined) => {
    if (kind !== 'artifact' || filename !== undefined) return;
    for (const [name, declaration] of Object.entries(declarations ?? {})) {
      check();
      if (declaration && typeof declaration === 'object' && 'run' in declaration && promptArtifact(declaration.run) === id) {
        add(source, `automations.${name}.run.prompt`);
      }
    }
  };

  for (const entry of store.getEntries()) {
    const source = sources('entry', entry.meta.created);
    if (!source) continue;
    markdown(source, entry.content);
    if (kind === 'project' && entry.meta.projects?.includes(id)) add(source, 'projects');
    if (kind === 'action' && entry.meta.actions?.includes(id)) add(source, 'actions');
  }
  for (const [sourceId, project] of store.getProjects()) {
    const source = sources('project', sourceId);
    if (!source) continue;
    markdown(source, project.body);
    if (kind === 'project' && project.frontMatter.related_projects?.some(link => link.project === id)) add(source, 'related_projects');
    automations(source, project.frontMatter.automations);
  }
  for (const [sourceId, action] of store.getActions()) {
    const source = sources('action', sourceId);
    if (!source) continue;
    markdown(source, action.body);
    if (kind === 'action' && action.frontMatter.occurrence?.template === id) add(source, 'occurrence.template');
    if (kind === 'artifact' && filename === undefined && promptArtifact(action.frontMatter.delegation?.run) === id) add(source, 'delegation.run.prompt');
  }
  for (const [sourceId, artifact] of store.getArtifacts()) {
    const source = sources('artifact', sourceId);
    if (source) markdown(source, artifact.body);
  }
  if (instance) {
    const source: Source = {
      sourceKind: 'instance', handle: instanceId ? `aside://${instanceId}/detail` : MANIFEST_FILE, filePath: resolve(root, MANIFEST_FILE),
    };
    markdown(source, instance.body);
    automations(source, instance.manifest.automations);
    const addresses = new Set([instanceId, instanceAlias(instanceId, root)]);
    for (const [sectionIndex, section] of (instance.manifest.config?.webapp?.sidebar ?? []).entries()) {
      for (const [itemIndex, item] of section.items.entries()) {
        check();
        const field = item.timeline === undefined ? 'entity' : 'timeline';
        const value = item.timeline ?? item.entity;
        if (value !== undefined) for (const ref of sidebarReferences(value, addresses, resolveFileAlias)) {
          match(source, `config.webapp.sidebar[${sectionIndex}].items[${itemIndex}].${field}`, ref);
        }
      }
    }
  }
  return {handle, found, backlinks: [...backlinks.values()].sort((a, b) =>
    a.handle.localeCompare(b.handle) || a.field.localeCompare(b.field) || a.targetHandle.localeCompare(b.targetHandle)),
  ...(issue ? {issue} : {})};
}
