import { ATTACHMENT_POLL_INTERVAL_MS } from '../core/system-config.js';
import { existsSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import type { Stats } from 'node:fs';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { watch as chokidarWatch } from 'chokidar';
import { InstanceReadCache, readInstanceData, readInstanceIndexes, type InstanceFile } from '../core/reader.js';
import { assertManagedPath, readManagedText, isManagedInstancePath, type ManagedReadOptions } from '../core/managed-path.js';
import { artifactAttachmentPath, artifactHandle, collectArtifactReferenceSources, listArtifactAttachments, parseArtifactHandle } from '../core/artifact.js';
import { isMap, parseDocument } from 'yaml';
import { parseProjectFile, parseActionFile, parseArtifactFile, parseWeeklyFile, parseInstanceRecord } from '../core/parser.js';
import type { ArtifactReferenceSource } from '../core/artifact.js';
import { artifactReferenceSources, type Relations } from '../core/record-model.js';
import { DataCore } from '../core/data-core.js';
import { loadedSourceVersion } from '../core/source-version.js';
import {readSourceMetadata, type SourceMetadata} from '../core/source-metadata.js';
import {readAttachmentFiles, readReferenceRoots, type AttachmentFile} from '../core/attachment-metadata.js';
import {readExecutionContextSnapshot} from './execution-context.js';
import {publishReadonly, publishTransportSnapshot} from './publication.js';
import {sourceDiagnostic, sourceHealthPublication, type SourceHealth, type SourceHealthPublication, type SourceRecordKind} from './source-health.js';
import {type ExecutionContextSnapshot} from '../core/execution-context.js';
import { assertRecurrence, assertRecurrenceUpdate, assertOccurrence, CompiledRecurrence, occurrenceKey, recurrenceIssues, type RecurrenceSchedule } from '../core/recurrence.js';
import type { CoreRecords, DataSnapshot } from '../core/data-snapshot.js';
import { isInstanceId } from '../core/identity.js';
import { MANIFEST_FILE, readInstanceRecordResult, readManifestResult, emptyManifest } from '../core/instance.js';
import { serializeProject, serializeAction, serializeArtifact, serializeAttachments } from './serialize.js';
import {prepareArtifactSource, type ArtifactSourceOptions} from './artifact-source.js';
import type { RelatedProjectEdits } from '../core/link-edits.js';
import type { AutomationEdits } from '../core/automation-edits.js';
import { mergeMetadata, RECORD_FRONT_MATTER } from '../core/metadata.js';
import { assertScheduling } from '../core/scheduling.js';
import {prependIndex, updateIndexDescription} from './index-file.js';
import {oneLineDescription} from '../core/description.js';
import {writeFileCrashSafe} from '../storage/atomic-file.js';
import { readRecurrenceHistoryState, recurrenceHistoryPath, writeRecurrenceHistory, type RecurrenceHistoryState } from './recurrence-history.js';
import { persistMutationWrite, recordMutationChange, recordMutationFailure, type MutationChange } from './mutation-result.js';
import type {
  Entry,
  Project,
  Action,
  Artifact,
  ProjectFrontMatter,
  ActionFrontMatter,
  ArtifactFrontMatter,
  Manifest,
  IndexItem,
  ParseIssue,
  ParseResult,
  IndexKind,
  RecordIndexes,
  InstanceRecord,
} from '../core/types.js';
import { errorMessage } from '../core/error.js';
import {weekFileId} from '../core/record-reference.js';
import { managedFileAliasResolver } from '../core/managed-file-alias.js';
import { artifactAttachmentRelativePath } from '../core/artifact-reference.js';
import { extractContentReferences, extractSidebarContentReferences, type ContentReference } from '../core/content-reference.js';
import { formatResourceUrl, isLocalResourceUrl, markdownResourceUrls, parseResourceUrl, type ResourceTarget } from '../core/resource-url.js';
import { checkoutInfo } from '../core/worktree.js';
import {renderMarkdownBodyEdits, type MarkdownBodyEdit, type MarkdownBodyPatch, type MarkdownBodyTarget} from './bulk-markdown.js';
import {removeIndexRows, removeWeeklyEntry} from './record-deletion.js';

// Which entity's year index a synchronous update targets.
export type { IndexKind } from '../core/types.js';

// What one load of the instance yields: the state `rebuild` swaps in whole.
interface Loaded extends CoreRecords {
  files: Record<IndexKind, Map<string, string>>;
}

interface StorePublication {
  entries: Entry[];
  projects: ReadonlyMap<string, Project>;
  actions: ReadonlyMap<string, Action>;
  artifacts: ReadonlyMap<string, Artifact>;
  indexes: RecordIndexes;
  instance: InstanceRecord | null;
  manifest: Manifest;
  issues: ParseIssue[];
  sourceHealth: SourceHealthPublication;
  relations?: Relations;
  sourceMetadata: SourceMetadata;
  executionContext: ExecutionContextSnapshot;
  attachmentFiles: ReadonlyMap<string, readonly AttachmentFile[]>;
  referenceRoots: readonly string[];
  referencedArtifactFiles: string[];
  artifactReferenceSources: ArtifactReferenceSource[];
}
const EMPTY_LIST = Object.freeze([]) as never[];

function attachmentStat(root: string, file: string): Stats | undefined {
  try {
    assertManagedPath(root, dirname(file), 'directory');
    return lstatSync(file);
  } catch { return undefined; }
}

function attachmentChanged(current: Stats | undefined, previous: Stats | undefined): boolean {
  if (!current || !previous) return current !== previous;
  return current.mtimeMs !== previous.mtimeMs || current.ctimeMs !== previous.ctimeMs || current.size !== previous.size || current.ino !== previous.ino || current.nlink !== previous.nlink;
}

function observeArtifactAttachments(dataDir: string, id: string, frontMatter: ArtifactFrontMatter): string[] {
  const attachments = listArtifactAttachments(dataDir, id);
  if (attachments.length) frontMatter.attachments = attachments;
  else delete frontMatter.attachments;
  return attachments;
}

// Attachment-only reconciliation edits the YAML document instead of serializing
// the parsed record, preserving custom keys, comments, and the exact body bytes.
interface AttachmentMetadata {content: string; values?: Map<unknown, unknown>}
function reconcileArtifactAttachments(dataDir: string, id: string, artifact: Artifact, file: string, owner: object, cache: Map<string, AttachmentMetadata>): boolean {
  let original: string;
  try { original = readManagedText(dataDir, file); }
  catch (error) { cache.delete(file); throw error; }
  const attachments = observeArtifactAttachments(dataDir, id, artifact.frontMatter);
  const match = original.match(RECORD_FRONT_MATTER);
  if (!match) { cache.delete(file); return false; }
  const metadata = (match[2] ?? '').replace(/\r(?=\n|$)/g, '');
  let saved = cache.get(file);
  if (saved?.content !== original) {
    const document = parseDocument(metadata);
    saved = {content: original, ...(!document.errors.length && isMap(document.contents)
      ? {values: document.toJS({mapAsMap: true}) as Map<unknown, unknown>} : {})};
    cache.set(file, saved);
  }
  const values = saved.values;
  if (!values) return false;
  if (attachments.length ? JSON.stringify(values.get('attachments')) === JSON.stringify(attachments) : !values.has('attachments')) return false;
  const newline = match[1].endsWith('\r\n') ? '\r\n' : '\n';
  const yaml = mergeMetadata(metadata, serializeAttachments(attachments), ['attachments'], file).replace(/\n/g, newline);
  persistMutationWrite(owner, {kind: 'artifact', id, effect: 'UPDATED', path: file, fields: ['attachments']},
    () => writeFileCrashSafe(file, `${match[1]}${yaml}${newline}${match[3]}${match[4] ?? ''}`, dataDir));
  return true;
}

// Template rules the reload check and saveAction both enforce. Each caller
// decides when a template counts as cleared and whether it is still referenced.
function assertTemplateOnly(frontMatter: ActionFrontMatter): void {
  if (frontMatter.scheduled || frontMatter.resolution || frontMatter.occurrence) throw new Error('A recurrence template cannot also be scheduled, resolved, or an occurrence.');
}
function clearedTemplateError(referenced: boolean): Error {
  return new Error(referenced ? 'Cannot remove recurrence from a referenced template; retain the template with recurrence: [].'
    : 'Cannot clear a recurrence template; remove its schedules and retain recurrence: [].');
}

export class Store {
  private changeListeners = new Set<() => void>();
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }
  private dataDir: string;
  private readonly core = new DataCore();
  private readonly readCache = new InstanceReadCache();
  private readonly attachmentMetadata = new Map<string, AttachmentMetadata>();
  private publication?: StorePublication;
  private snapshotCache: Promise<DataSnapshot> | undefined;
  private revision = 0;
  private sourceVersion?: string;
  private sourceMetadata: SourceMetadata = {years: []};
  private executionContext!: ExecutionContextSnapshot;
  private attachmentFiles = new Map<string, readonly AttachmentFile[]>();
  private referenceRoots: readonly string[] = [];
  private qualifiedResourceScopeConfirmed = true;
  private localResourceAuthority?: string;
  private mutationResourceAuthority?: string | null;
  private recordRevision = 0;
  private readonly indexRevisions: Record<IndexKind, number> = { notes: 0, projects: 0, actions: 0, artifacts: 0 };
  private get entries(): Entry[] { return this.core.getEntries(); }
  private get projects(): ReadonlyMap<string, Project> { return this.core.getProjects(); }
  private get actions(): ReadonlyMap<string, Action> { return this.core.getActions(); }
  private get artifacts(): ReadonlyMap<string, Artifact> { return this.core.getArtifacts(); }
  private get indexes(): RecordIndexes { return this.core.getIndexes(); }
  private get relations(): Relations { return this.core.cachedRelations(); }
  private get manifest(): Manifest { return this.core.getInstance()?.manifest ?? emptyManifest(); }
  private get issues(): ParseIssue[] { return this.core.getIssues(); }
  private set issues(issues: ParseIssue[]) { this.core.setIssues(issues); this.invalidateSnapshots(); }
  snapshot(): Promise<DataSnapshot> {
    // DataCore's browser adapter may derive a missing graph on demand. The
    // daemon adapter must wait for lifecycle publication instead.
    try {this.getRelations();}
    catch (error) {return Promise.reject(error);}
    return this.snapshotCache ??= this.core.snapshot().then(publishTransportSnapshot);
  }
  // Includes descriptions, diagnostics, and attachment metadata, not just records.
  getRevision(): number { return this.revision; }
  getSourceMetadata(): SourceMetadata {return this.published().sourceMetadata;}
  getExecutionContext(): ExecutionContextSnapshot {return this.published().executionContext;}
  getAttachmentFiles(id: string): readonly AttachmentFile[] {return this.published().attachmentFiles.get(id) ?? EMPTY_LIST;}
  getReferenceRoots(): readonly string[] {return this.published().referenceRoots;}
  getLocalResourceAuthority(): string | undefined {
    return this.mutationResourceAuthority === undefined ? this.localResourceAuthority : this.mutationResourceAuthority ?? undefined;
  }
  withQualifiedResourceAuthority<T>(authority: string | null, effect: () => T): T {
    const previous = this.mutationResourceAuthority;
    this.mutationResourceAuthority = authority;
    try { return effect(); }
    finally { this.mutationResourceAuthority = previous; }
  }
  setQualifiedResourceScope(confirmed: boolean): void {
    if (confirmed === this.qualifiedResourceScopeConfirmed) return;
    this.qualifiedResourceScopeConfirmed = confirmed;
    this.buildRelationships();
  }
  getSourceHealth(): SourceHealth {return this.published().sourceHealth.corpus;}
  getManifestSourceHealth(): SourceHealth {return this.published().sourceHealth.manifest;}
  getRecordSourceHealth(kind: SourceRecordKind, id: string): SourceHealth {
    const health = this.published().sourceHealth;
    return health.records[kind].get(id) ?? health.unknownRecord;
  }
  getRecordIssues(kind: SourceRecordKind, id: string): readonly ParseIssue[] {
    return this.published().sourceHealth.recordIssues[kind].get(id) ?? EMPTY_LIST;
  }
  /** Use-time source guards belong to the source owner, including checks around
   * external side effects. Ordinary feature queries never call these methods. */
  assertSourceIdentity(expectedId: string, fallbackId = ''): void {
    const manifest = readManifestResult(this.dataDir);
    const issue = manifest.issues.find(issue => issue.code === 'read_error');
    if (issue) throw new Error(issue.message);
    if ((manifest.value.id || fallbackId) !== expectedId) throw new Error('Instance identity changed; retry after lifecycle reconciliation');
  }
  actionMatchesSource(id: string, expected: {frontMatter: ActionFrontMatter; body: string}): boolean {
    const file = this.getActionFile(id);
    if (!file) return false;
    try {
      const disk = parseActionFile(readManagedText(this.dataDir, file)).value;
      return isDeepStrictEqual(disk.frontMatter, expected.frontMatter) && disk.body === expected.body;
    } catch {return false;}
  }
  captureActionSourceGuard(id: string, expected: Action | undefined = this.getAction(id)): () => boolean {
    const file = this.getActionFile(id);
    const source = file ? readManagedText(this.dataDir, file) : undefined;
    const version = JSON.stringify(expected);
    return () => {
      try {return (!file || readManagedText(this.dataDir, file) === source) && JSON.stringify(this.getAction(id)) === version;}
      catch {return false;}
    };
  }
  notePersistedChanges(changes: readonly MutationChange[]): void {
    if (!changes.length) return;
    const years = new Set(this.sourceMetadata.years);
    let lastEdited = this.sourceMetadata.lastEdited ? Date.parse(this.sourceMetadata.lastEdited) : 0;
    for (const change of changes) {
      const path = change.path && relative(this.dataDir, change.path);
      if (!path || !isManagedInstancePath(path)) continue;
      const year = path.match(/^(?:notes|projects|actions|artifacts)[/\\](\d{4})(?:[/\\]|$)/)?.[1];
      if (year) years.add(year);
      try {lastEdited = Math.max(lastEdited, lstatSync(change.effect === 'REMOVED' ? dirname(change.path!) : change.path!).mtimeMs);}
      catch { /* Source repair handles a target changed after persistence. */ }
    }
    this.sourceMetadata = {years: [...years].sort(), ...(lastEdited ? {lastEdited: new Date(lastEdited).toISOString()} : {})};
    if (this.publication) this.publication = Object.freeze({...this.publication, sourceMetadata: publishReadonly(this.sourceMetadata)});
  }
  getSourceVersion(): string {
    if (this.sourceVersion === undefined) throw new Error('Instance source update is incomplete. Wait for lifecycle reconciliation before searching.');
    return this.sourceVersion;
  }
  getRecordRevision(): number { return this.recordRevision; }
  getIndexRevision(kind: IndexKind): number { return this.indexRevisions[kind]; }
  private invalidateSnapshots(indexKind?: IndexKind): void {
    this.snapshotCache = undefined;
    this.publication = undefined;
    this.sourceVersion = undefined;
    this.revision++;
    if (indexKind) this.indexRevisions[indexKind]++;
    else this.recordRevision++;
  }
  private capturePublication(): StorePublication {
    let relations: Relations | undefined;
    try {relations = this.relations;}
    catch { /* A durable record update may precede failed graph publication. */ }
    // Generated collections are stable immutable views. Native Map/Set values
    // retained from YAML remain cloneable data through defensive field copies.
    const sourceHealth = sourceHealthPublication(this.dataDir, relations ? this.issues : [...this.issues, {
      severity: 'error', code: 'rebuild_failed', message: 'Instance source update is incomplete. Wait for lifecycle reconciliation.',
    }], this.files);
    const protectedCollections = new Set<object>([
      this.projects, this.actions, this.artifacts, this.attachmentFiles, ...Object.values(relations ?? {}),
      ...Object.values(sourceHealth.records), ...Object.values(sourceHealth.recordIssues),
    ]);
    return publishReadonly({
      entries: this.entries, projects: this.projects, actions: this.actions, artifacts: this.artifacts,
      indexes: this.indexes, instance: this.core.getInstance(), manifest: this.manifest,
      issues: this.issues, sourceHealth, relations, sourceMetadata: this.sourceMetadata,
      executionContext: this.executionContext, attachmentFiles: this.attachmentFiles,
      referenceRoots: this.referenceRoots, referencedArtifactFiles: this.referencedArtifactFiles,
      artifactReferenceSources: artifactReferenceSources(this.core.getRecords()),
    }, protectedCollections);
  }
  private published(): StorePublication {
    // A failed partial write can invalidate a revision before the final publish.
    // Capture that revision once as well; repeated reads retain the same view.
    return this.publication ??= this.capturePublication();
  }
  private publishSourceChange(allowIncomplete = false): void {
    // Detach once per owner publication. Old generations remain stable even
    // when the owner updates records or indexes in place.
    try {
      this.publication = this.capturePublication();
      this.sourceVersion = loadedSourceVersion(this);
    }
    catch (error) {
      this.sourceVersion = undefined;
      if (!allowIncomplete) throw error;
    }
    for (const listener of this.changeListeners) {
      try {listener();} catch { /* One observer cannot prevent owner delivery. */ }
    }
  }

  recordRebuildFailure(error: unknown): void {
    const message = `Instance source refresh failed: ${errorMessage(error)}`;
    if (this.sourceVersion !== undefined && this.issues.some(issue => issue.code === 'rebuild_failed' && issue.message === message)) return;
    this.issues = [...this.issues.filter(issue => issue.code !== 'rebuild_failed'), {
      severity: 'error', code: 'rebuild_failed', message,
    }];
    this.publishSourceChange(true);
  }
  private referencedArtifactFiles: string[] = [];
  private attachmentWatches = new Map<string, Stats | undefined>();
  private attachmentPoll: ReturnType<typeof setInterval> | undefined;
  // Absolute file path each entity was loaded from, per kind. Entries map to
  // their weekly file (several entries share one); the rest to their own file.
  private files: Record<IndexKind, Map<string, string>> = { notes: new Map(), projects: new Map(), actions: new Map(), artifacts: new Map() };
  private watcher: ReturnType<typeof chokidarWatch> | null = null;
  private onSourceInvalidated?: () => void;
  private recurrenceHistory = new Map<string, RecurrenceSchedule[]>();
  private pendingRecurrenceDeletions = new Map<string, string>();
  private recurrenceHistoryFile: string | undefined;
  private recurrenceHistoryError: string | undefined;

  constructor(dataDir: string, {reconcile = true, strictUtf8 = false}: ManagedReadOptions & {reconcile?: boolean} = {}) {
    this.dataDir = resolve(dataDir);
    if (reconcile) this.publishObservedSource(true, {strictUtf8});
    else this.rebuildSource(false, {strictUtf8});
  }

  // Load into fresh structures first and only swap them in on success, so a
  // throw mid-load (e.g. under the watcher) keeps the previous state intact.
  rebuild(): void {
    this.publishObservedSource(true);
  }

  /** Observe authored source for a synchronous deletion guard without writing. */
  refreshDeletionSnapshot(): void {
    this.publishObservedSource(false, {strictUtf8: true});
  }

  private publishObservedSource(reconcile: boolean, options?: ManagedReadOptions): void {
    try { this.rebuildSource(reconcile, options); }
    catch (error) {
      // A durable write may already exist even though loading its new state
      // failed. Publish unavailability before the caller can reuse an old hash.
      this.recordRebuildFailure(error);
      throw error;
    }
  }

  private rebuildSource(reconcile: boolean, options?: ManagedReadOptions): void {
    const loaded = this.load(reconcile, options);
    this.referenceRoots = readReferenceRoots(this.dataDir);
    this.executionContext = readExecutionContextSnapshot(this.dataDir);
    const historyFile = recurrenceHistoryPath(this.dataDir, loaded.instance.manifest.id ?? '');
    if (historyFile !== this.recurrenceHistoryFile || this.recurrenceHistoryError) {
      if (historyFile !== this.recurrenceHistoryFile) {
        this.recurrenceHistory = new Map();
        this.pendingRecurrenceDeletions = new Map();
      }
      this.recurrenceHistoryFile = historyFile;
      try {
        const state = readRecurrenceHistoryState(historyFile);
        this.recurrenceHistory = state.schedules;
        this.pendingRecurrenceDeletions = state.pendingDeletions;
        this.recurrenceHistoryError = undefined;
      }
      catch (error) { this.recurrenceHistoryError = `Cannot read accepted recurrence history: ${(error as Error).message}`; }
    }
    const accepted = new Map(this.recurrenceHistory);
    const referencedTemplates = new Set([...loaded.actions.values()].flatMap(action => action.frontMatter.occurrence ? [action.frontMatter.occurrence.template] : []));
    const pending = new Map(this.pendingRecurrenceDeletions);
    const completed = new Set<string>();
    for (const [id, file] of pending) {
      // Cancellation never discards the baseline of a surviving record.
      if (loaded.actions.has(id)) pending.delete(id);
      else if (!referencedTemplates.has(id) && this.recurrenceActionIsAbsent(file)) {
        accepted.delete(id);
        pending.delete(id);
        completed.add(id);
      }
    }
    const coveredOriginals = new Map<string, Set<string>>();
    for (const action of loaded.actions.values()) if (action.frontMatter.occurrence) {
      const occurrence = action.frontMatter.occurrence;
      const originals = coveredOriginals.get(occurrence.template) ?? new Set<string>();
      originals.add(occurrence.original);
      coveredOriginals.set(occurrence.template, originals);
    }
    for (const [id, action] of loaded.actions) {
      const before = this.recurrenceHistory.get(id);
      try {
        if (this.recurrenceHistoryError && (before || action.frontMatter.recurrence)) throw new Error(this.recurrenceHistoryError);
        const file = loaded.files.actions.get(id), relativeFile = file && relative(this.dataDir, file);
        if ((before || action.frontMatter.recurrence !== undefined) && loaded.issues.some(issue => issue.severity === 'error' && (issue.file === file || issue.file === relativeFile) && (issue.field === 'recurrence' || issue.code === 'invalid_yaml'))) throw new Error('Recurrence declaration is malformed; preserve accepted history until it is repaired.');
        if (action.frontMatter.recurrence) {
          assertRecurrence(action.frontMatter.recurrence);
          assertTemplateOnly(action.frontMatter);
        } else if (before) throw clearedTemplateError(referencedTemplates.has(id));
        assertRecurrenceUpdate(before, action.frontMatter.recurrence, new Date(), coveredOriginals.get(id));
        if (action.frontMatter.recurrence) accepted.set(id, structuredClone(action.frontMatter.recurrence));
        else accepted.delete(id);
      }
      catch (error) { loaded.issues.push({ severity: 'error', code: 'recurrence_history_changed', message: (error as Error).message, file: loaded.files.actions.get(id), field: 'recurrence' }); }
    }
    for (const id of this.recurrenceHistory.keys()) if (!loaded.actions.has(id) && !completed.has(id)) loaded.issues.push({ severity: 'error', code: 'invalid_recurrence_relationship', message: `${id}: Recurrence template is missing; retain the template and end its final rule.`, file: this.files.actions.get(id), field: 'recurrence' });
    if (reconcile && !this.recurrenceHistoryError &&
      (pending.size !== this.pendingRecurrenceDeletions.size || JSON.stringify([...accepted]) !== JSON.stringify([...this.recurrenceHistory]))) {
      try {
        writeRecurrenceHistory(historyFile, accepted, pending);
        this.recurrenceHistory = accepted;
        this.pendingRecurrenceDeletions = pending;
      }
      catch (error) {
        this.recurrenceHistoryError = `Cannot save accepted recurrence history: ${(error as Error).message}`;
        for (const [id, action] of loaded.actions) if (action.frontMatter.recurrence) loaded.issues.push({ severity: 'error', code: 'recurrence_history_changed', message: this.recurrenceHistoryError, file: loaded.files.actions.get(id), field: 'recurrence' });
        for (const id of completed) loaded.issues.push({severity: 'error', code: 'recurrence_history_changed',
          message: this.recurrenceHistoryError, file: this.pendingRecurrenceDeletions.get(id), field: 'recurrence'});
      }
    }
    for (const message of recurrenceIssues(loaded.actions)) loaded.issues.push({ severity: 'error', code: 'invalid_recurrence_relationship', message });
    this.core.replaceRecords(loaded);
    this.invalidateSnapshots();
    const present: Record<IndexKind, Set<string>> = {
      notes: new Set(this.core.getEntries().map(entry => entry.meta.created)),
      projects: new Set(this.core.getProjects().keys()), actions: new Set(this.core.getActions().keys()), artifacts: new Set(this.core.getArtifacts().keys()),
    };
    for (const kind of Object.keys(present) as IndexKind[]) for (const [id, file] of this.files[kind]) {
      if (present[kind].has(id) && !loaded.files[kind].has(id)) loaded.files[kind].set(id, file);
    }
    this.files = loaded.files;
    const publishedPaths = Object.values(this.files).flatMap(files => [...files.values()].map(file => relative(this.dataDir, file)));
    for (const [kind, items] of Object.entries(this.indexes)) for (const {id} of items) publishedPaths.push(join(kind, id.slice(0, 4), 'index.yaml'));
    this.sourceMetadata = readSourceMetadata(this.dataDir, publishedPaths);
    this.buildRelationships();
  }

  private recurrenceActionIsAbsent(relativePath: string): boolean {
    try {assertManagedPath(this.dataDir, relativePath, 'file');}
    catch (error) {return (error as NodeJS.ErrnoException).code === 'ENOENT';}
    return false;
  }

  // Raw data access

  getEntries(): Entry[] {
    return this.published().entries;
  }

  getProject(id: string): Project | undefined {
    return this.published().projects.get(id);
  }

  getAction(id: string): Action | undefined {
    return this.published().actions.get(id);
  }

  getArtifact(id: string): Artifact | undefined {
    return this.published().artifacts.get(id);
  }

  // Stable, immutable views of the last owner-published generation.
  getProjects(): ReadonlyMap<string, Project> {
    return this.published().projects;
  }

  getActions(): ReadonlyMap<string, Action> {
    return this.published().actions;
  }

  getArtifacts(): ReadonlyMap<string, Artifact> {
    return this.published().artifacts;
  }

  getActionIds(): string[] {
    return Array.from(this.actions.keys());
  }

  getNoteIndex(): IndexItem[] {
    return this.published().indexes.notes;
  }

  getProjectIndex(): IndexItem[] {
    return this.published().indexes.projects;
  }

  getActionIndex(): IndexItem[] {
    return this.published().indexes.actions;
  }

  getArtifactIndex(): IndexItem[] {
    return this.published().indexes.artifacts;
  }

  // The one-line index description of an entity, when it is indexed.
  getIndexDescription(kind: IndexKind, id: string): string | undefined {
    return this.published().indexes[kind].find((item) => item.id === id)?.description;
  }

  getDataDir(): string {
    return this.dataDir;
  }

  // Absolute path of the file backing an entity, for agents that want to edit
  // it directly. Entries resolve to their weekly file. Undefined if unknown.
  getEntryFile(id: string): string | undefined {
    return this.files.notes.get(id);
  }

  getProjectFile(id: string): string | undefined {
    return this.files.projects.get(id);
  }

  getActionFile(id: string): string | undefined {
    return this.files.actions.get(id);
  }

  getArtifactFile(id: string): string | undefined {
    return this.files.artifacts.get(id);
  }

  // Instance manifest (name/description/version) from `aside.md`.
  getInstance() { return this.published().instance; }

  getManifest(): Manifest {
    return this.published().manifest;
  }

  // Parse issues collected during the last rebuild, tagged with their file
  // (relative to the data dir). The server surfaces these to the agent so it
  // knows when a file was loaded best-effort rather than cleanly.
  getIssues(): ParseIssue[] {
    return this.published().issues;
  }

  // Derived relationships

  getRelations(): Relations {
    const relations = this.published().relations;
    if (!relations) throw new Error('Relationships have not been loaded.');
    return relations;
  }

  getProjectsForArtifact(id: string): string[] {
    return Array.from(this.relations.projectsByArtifact.get(id) ?? []);
  }

  getActionsForArtifact(id: string): string[] {
    return Array.from(this.relations.actionsByArtifact.get(id) ?? []);
  }

  getArtifactBacklinks(id: string): string[] {
    return Array.from(this.relations.artifactBacklinks.get(id) ?? []);
  }

  getReferencedArtifactFiles(): string[] {
    return this.published().referencedArtifactFiles;
  }

  getArtifactReferenceSources(): ArtifactReferenceSource[] {
    return this.published().artifactReferenceSources;
  }

  // ----- Writes: disk and memory together -----
  // capture and update persist every change through these methods, so the on-disk
  // file and the in-memory copy are derived from the same serialization. This
  // includes untouched metadata preserved from a newer external edit. A read
  // later in the same call — and the calendar sync that
  // follows — sees fresh state without waiting for the watcher (which stays, below,
  // only to pick up edits made outside these tools). Each method mirrors the parser
  // (trims body/content, drops empty lists) so memory equals a rebuild from disk.

  /** Check the published selection against disk without running reconciliation.
   * A newly created file or a changed filter input can add matches to a plan. */
  assertMarkdownSourceCurrent(): void {
    this.assertSourceIdentity(this.getManifest().id);
    const source = readInstanceData(this.dataDir, this.readCache);
    const changed = () => new Error('Instance source changed since the bulk edit preview. Preview the edit again after source reconciliation.');
    const {errors, ...groups} = source;
    const observedIssues = [...errors, ...Object.values(groups).flatMap(files =>
      files.flatMap(file => file.issues.map(issue => ({...issue, file: file.relPath}))))];
    if (!sourceHealthPublication(this.dataDir, observedIssues, this.files).corpus.complete) throw changed();
    const entries = new Map(this.entries.map(entry => [entry.meta.created, entry]));
    const observed = source.weeks.flatMap(week => week.value.entries.map(entry => [week.relPath, entry] as const));
    if (observed.length !== entries.size || new Set(observed.map(([, entry]) => entry.meta.created)).size !== observed.length
      || observed.some(([path, entry]) => this.files.notes.get(entry.meta.created) !== join(this.dataDir, path)
        || !isDeepStrictEqual(entries.get(entry.meta.created), entry))) throw changed();

    const sameRecords = <T>(kind: IndexKind, files: InstanceFile<T>[], records: ReadonlyMap<string, T>): boolean =>
      files.length === records.size && new Set(files.map(file => file.id)).size === files.length
      && files.every(file => this.files[kind].get(file.id) === join(this.dataDir, file.relPath)
        && isDeepStrictEqual(records.get(file.id), file.value));
    for (const {id, value} of source.artifacts) observeArtifactAttachments(this.dataDir, id, value.frontMatter);
    if (!sameRecords('projects', source.projects, this.projects) || !sameRecords('actions', source.actions, this.actions)
      || !sameRecords('artifacts', source.artifacts, this.artifacts)) throw changed();
    // GraphQL uses the last index description for each record.
    const descriptions = (items: IndexItem[]) => new Map(items.map(({id, description}) => [id, description]));
    for (const [kind, files] of [
      ['notes', source.noteIndexes], ['projects', source.projectIndexes],
      ['actions', source.actionIndexes], ['artifacts', source.artifactIndexes],
    ] as const) {
      const index = [...files].reverse().flatMap(file => file.value);
      if (!isDeepStrictEqual(descriptions(this.indexes[kind]), descriptions(index))) throw changed();
    }
  }

  private markdownBodyFiles<T extends MarkdownBodyTarget>(targets: readonly T[]): Map<string, T[]> {
    const files = new Map<string, T[]>();
    const index = {entry: 'notes', project: 'projects', action: 'actions', artifact: 'artifacts'} as const;
    const seen = new Set<string>();
    for (const target of targets) {
      const key = `${target.kind}/${target.id}`;
      if (seen.has(key)) throw new Error(`Duplicate Markdown edit target: ${key}.`);
      seen.add(key);
      const file = this.files[index[target.kind]].get(target.id);
      if (!file) throw new Error(`Markdown source is unavailable for ${target.kind} ${target.id}. Preview the edit again.`);
      const group = files.get(file);
      if (group) group.push(target);
      else files.set(file, [target]);
    }
    return files;
  }

  private readMarkdownFile(file: string): string {
    try { return readManagedText(this.dataDir, file, {strictUtf8: true}); }
    catch (error) { throw new Error(`Cannot read Markdown source ${file}: ${errorMessage(error)}`, {cause: error}); }
  }

  previewMarkdownBodyEdits(edits: readonly MarkdownBodyPatch[]): {versions: ReadonlyMap<string, string>; blockers: string[]} {
    const versions = new Map<string, string>(), blockers: string[] = [];
    for (const [file, group] of this.markdownBodyFiles(edits)) {
      try { versions.set(file, renderMarkdownBodyEdits(file, this.readMarkdownFile(file), group).version); }
      catch (error) {
        blockers.push(errorMessage(error));
        if (blockers.length >= 20) break;
      }
    }
    return {versions, blockers};
  }

  replaceMarkdownBodies(edits: readonly MarkdownBodyEdit[]): void {
    const instanceId = this.getManifest().id;
    const files = [...this.markdownBodyFiles(edits)].map(([path, group]) => {
      const before = this.readMarkdownFile(path);
      return {path, before, after: renderMarkdownBodyEdits(path, before, group).text, group};
    });
    let saved = false;
    try {
      for (const {path, before, after, group} of files) {
        if (before === after) continue;
        const modified = group.filter(edit => edit.text !== edit.replacement);
        const changes = modified.map(({kind, id}): MutationChange => ({
          kind, id, path, effect: 'UPDATED', fields: [kind === 'entry' ? 'content' : 'body'],
        }));
        persistMutationWrite(this, changes[0], () => writeFileCrashSafe(path, after, this.dataDir, () => {
          if (this.readMarkdownFile(path) !== before) throw new Error(`Markdown source changed in ${path}. Preview the edit again.`);
          this.assertSourceIdentity(instanceId);
        }));
        for (const change of changes.slice(1)) recordMutationChange(this, change);
        saved = true;
        const {kind, id, replacement} = modified[0];
        const body = replacement.trim();
        switch (kind) {
          case 'entry':
            this.core.replaceEntryContents(weekFileId(basename(path)), new Map(modified.map(edit => [edit.id, edit.replacement.trim()])));
            break;
          case 'project': this.core.upsertEntity(kind, id, {...this.projects.get(id)!, body}); break;
          case 'action': this.core.upsertEntity(kind, id, {...this.actions.get(id)!, body}); break;
          case 'artifact': this.core.upsertEntity(kind, id, {...this.artifacts.get(id)!, body}); break;
        }
      }
    } finally {
      if (saved) {
        try { this.buildRelationships(); }
        catch (error) { this.recordRebuildFailure(error); throw error; }
      }
    }
  }

  /** Called by the owner after a fresh incoming-reference check. */
  deleteSavedRecord(kind: SourceRecordKind, id: string): void {
    const instanceId = this.getManifest().id;
    const collection = {entry: 'notes', project: 'projects', action: 'actions', artifact: 'artifacts'} as const;
    const file = this.files[collection[kind]].get(id);
    if (!file) throw new Error(`No saved ${kind} "${id}" to delete.`);
    const changed = (path: string) => new Error(`Source changed in ${path}. Check backlinks and retry deletion.`);
    const before = this.readMarkdownFile(file);
    const target = kind === 'entry' ? this.entries.find(entry => entry.meta.created === id)
      : kind === 'project' ? this.projects.get(id) : kind === 'action' ? this.actions.get(id) : this.artifacts.get(id);
    const parsed = kind === 'entry' ? parseWeeklyFile(before, basename(file)).value.entries.find(entry => entry.meta.created === id)
      : kind === 'project' ? parseProjectFile(before).value : kind === 'action' ? parseActionFile(before).value : parseArtifactFile(before).value;
    const attachments = kind === 'artifact' ? listArtifactAttachments(this.dataDir, id) : [];
    if (kind === 'artifact' && parsed && 'frontMatter' in parsed) {
      const metadata = (parsed as Artifact).frontMatter;
      if (attachments.length) metadata.attachments = attachments;
      else delete metadata.attachments;
    }
    if (!target || !isDeepStrictEqual(parsed, target)) throw changed(file);
    const weekly = kind === 'entry' ? removeWeeklyEntry(before, basename(file), id) : undefined;
    const assets = attachments.map(name => {
      const path = artifactAttachmentPath(this.dataDir, id, name);
      return {name, path, stat: lstatSync(assertManagedPath(this.dataDir, path, 'file'))};
    });
    const {files, errors} = readInstanceIndexes(this.dataDir, collection[kind]);
    if (errors.length) throw new Error(`Cannot read indexes before deletion: ${errors[0].file}: ${errors[0].message}`);
    const indexes = files.flatMap(({relPath, content}) => {
      const path = join(this.dataDir, relPath);
      const exact = this.readMarkdownFile(path);
      if (exact !== content) throw changed(path);
      const after = removeIndexRows(exact, id, path);
      return after === undefined ? [] : [{path, before: exact, after}];
    });
    let history: {path: string; before: RecurrenceHistoryState; staged: RecurrenceHistoryState; after: RecurrenceHistoryState} | undefined;
    if (kind === 'action' && (this.actions.get(id)?.frontMatter.recurrence !== undefined || this.recurrenceHistory.has(id))) {
      if (this.recurrenceHistoryError) throw new Error(this.recurrenceHistoryError);
      const path = this.recurrenceHistoryFile!;
      const before = readRecurrenceHistoryState(path);
      if (!isDeepStrictEqual(before.schedules, this.recurrenceHistory)
        || !isDeepStrictEqual(before.pendingDeletions, this.pendingRecurrenceDeletions)) throw changed(path);
      if (before.schedules.has(id)) {
        const staged = {...before, pendingDeletions: new Map(before.pendingDeletions)};
        staged.pendingDeletions.set(id, relative(this.dataDir, file).split(sep).join('/'));
        const after = {schedules: new Map(before.schedules), pendingDeletions: new Map(before.pendingDeletions)};
        after.schedules.delete(id);
        after.pendingDeletions.delete(id);
        history = {path, before, staged, after};
      }
    }

    let saved = false, failed = false, stagedHistory = false, removedRecord = false;
    const writeHistory = (path: string, expected: RecurrenceHistoryState, next: RecurrenceHistoryState) => {
      this.assertSourceIdentity(instanceId);
      if (!isDeepStrictEqual(readRecurrenceHistoryState(path), expected)) throw changed(path);
      writeRecurrenceHistory(path, next.schedules, next.pendingDeletions);
      this.recurrenceHistory = next.schedules;
      this.pendingRecurrenceDeletions = next.pendingDeletions;
    };
    const persist = (change: MutationChange, write: () => void) => {
      persistMutationWrite(this, change, () => {
        this.assertSourceIdentity(instanceId);
        write();
      });
      saved = true;
    };
    const rewrite = (path: string, original: string, next: string) => writeFileCrashSafe(path, next, this.dataDir, () => {
      if (this.readMarkdownFile(path) !== original) throw changed(path);
      this.assertSourceIdentity(instanceId);
    });
    const removedLinks = new Map<string, number>();
    try {
      if (history && !isDeepStrictEqual(history.before, history.staged)) {
        // Preserve the accepted baseline until the record is gone, with
        // enough durable information for the owner to recover after a crash.
        try {writeHistory(history.path, history.before, history.staged);}
        catch (error) {
          recordMutationFailure(this, {kind: 'recurrenceHistory', id, path: history.path, message: errorMessage(error)});
          throw error;
        }
        stagedHistory = true;
      }
      // Keep the record addressable if index or attachment cleanup fails.
      for (const index of indexes) {
        persist({kind: 'index', id, path: index.path, effect: 'REMOVED'}, () => rewrite(index.path, index.before, index.after));
      }
      for (const asset of assets) {
        persist({kind: 'attachment', id: artifactHandle(id, asset.name), path: asset.path, effect: 'REMOVED'}, () => {
          const path = assertManagedPath(this.dataDir, asset.path, 'file');
          const current = lstatSync(path);
          const {dev, ino, mtimeMs, ctimeMs, size, nlink} = asset.stat;
          const key = `${dev}:${ino}`, removed = removedLinks.get(key) ?? 0;
          // Removing an earlier hardlink changes ctime and link count without
          // modifying the file still exposed by this directory entry.
          if (current.dev !== dev || current.ino !== ino || current.mtimeMs !== mtimeMs || current.size !== size
            || current.nlink !== nlink - removed || (removed === 0 && current.ctimeMs !== ctimeMs)) throw changed(path);
          unlinkSync(path);
          removedLinks.set(key, removed + 1);
        });
      }
      persist({kind, id, path: file, effect: 'REMOVED'}, () => {
        if (weekly !== undefined) rewrite(file, before, weekly);
        else {
          const path = assertManagedPath(this.dataDir, file, 'file');
          if (this.readMarkdownFile(path) !== before || (kind === 'artifact' && listArtifactAttachments(this.dataDir, id).length)) throw changed(path);
          this.assertSourceIdentity(instanceId);
          unlinkSync(path);
        }
      });
      removedRecord = true;
      if (history) {
        const {path, staged, after} = history;
        persist({kind: 'recurrenceHistory', id, path, effect: 'REMOVED'}, () => {
          writeHistory(path, staged, after);
        });
      }
    } catch (error) {
      failed = true;
      if (history && stagedHistory && !removedRecord) {
        try {writeHistory(history.path, history.staged, history.before);}
        catch (rollbackError) {
          recordMutationFailure(this, {kind: 'recurrenceHistory', id, path: history.path,
            message: `Cannot clear pending recurrence deletion: ${errorMessage(rollbackError)}`});
        }
      }
      throw error;
    } finally {
      if (saved) {
        try {this.refreshDeletionSnapshot();}
        catch (error) {
          const message = `Saved changes could not be read back: ${errorMessage(error)}`;
          if (!failed) throw new Error(message, {cause: error});
          recordMutationFailure(this, {message});
        }
      }
    }
  }

  /** Mutation preflight supplies current source to a feature's pure merge
   * transform. Path validation and source observation stay in this adapter. */
  prepareSourceMutation<T>(file: string, prepare: (source: string | undefined) => T): T {
    assertManagedPath(this.dataDir, file, 'file', true);
    return prepare(this.readSource(file));
  }

  // A managed file's current text; a file that does not exist yet has none.
  private readSource(file: string): string | undefined {
    try { return readManagedText(this.dataDir, file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return undefined;
  }

  assertMutationPaths(files: readonly string[], allowMissing = true): void {
    for (const file of files) assertManagedPath(this.dataDir, file, 'file', allowMissing);
  }

  assertNewRecordPath(file: string, message: string): void {
    assertManagedPath(this.dataDir, file, 'file', true);
    if (existsSync(file)) throw new Error(message);
  }

  prepareActionCreation(prefix: string, year: number): {id: string; file: string} {
    const directory = join(this.dataDir, 'actions', String(year));
    this.assertMutationPaths([join(directory, 'index.yaml')]);
    let id = prefix, suffix = 1;
    for (;;) {
      const file = assertManagedPath(this.dataDir, join(directory, `${id}.md`), 'file', true);
      if (!existsSync(file) && !this.getAction(id)) return {id, file};
      id = `${prefix}-${++suffix}`;
    }
  }

  editInstance(fields: readonly string[], transform: (source: string) => string): void {
    const file = join(this.dataDir, MANIFEST_FILE);
    this.prepareSourceMutation(file, original => {
      if (original === undefined) throw new Error('Cannot update instance: aside.md is missing.');
      this.saveInstance(transform(original), fields, original);
    });
  }

  prepareArtifactSource(id: string, options: ArtifactSourceOptions) {
    return prepareArtifactSource(this, id, options);
  }

  private assertResourceAddressesAvailable(sourceUrl: string, body: string,
    removed: (target: ResourceTarget) => boolean, nextInstance?: ParseResult<InstanceRecord>, attachmentId?: string): void {
    const snapshot = new Store(this.dataDir, {reconcile: false, strictUtf8: true});
    try {
      const health = snapshot.getSourceHealth();
      if (!health.complete || (nextInstance?.issues ?? health.issues).some(issue =>
        issue.code === 'invalid_webapp_config' || issue.code === 'invalid_webapp_sidebar')) {
        const detail = health.issue?.file ? ` in ${health.issue.file}` : '';
        throw new Error(`Incoming references could not be fully checked${detail}.`);
      }
      const authority = this.getLocalResourceAuthority();
      const instance = nextInstance?.value ?? snapshot.getInstance();
      const instanceUrl = 'aside:/';
      const blocked = (target: ResourceTarget, source: string) => {
        if (removed(target)) throw new Error(`Cannot remove ${formatResourceUrl({target})}: incoming reference from ${source}.`);
      };
      const check = (url: ReturnType<typeof parseResourceUrl>, source: string) => {
        if (!url || !isLocalResourceUrl(url, authority)) return;
        blocked(url.target, source);
        const querySource = attachmentId && url.query?.get('source');
        const attachment = querySource ? parseResourceUrl(querySource) : undefined;
        if (attachment?.target.kind === 'artifact' && isLocalResourceUrl(attachment, authority)) blocked(attachment.target, source);
      };
      const roots = attachmentId ? snapshot.getReferenceRoots() : [];
      const fileAlias = attachmentId ? managedFileAliasResolver(this.dataDir, roots, undefined,
        posix.dirname(artifactAttachmentRelativePath(attachmentId, 'attachment')), message => { throw new Error(message); }) : undefined;
      const checkAttachment = (ref: ContentReference, source: string) => {
        if (ref.kind !== 'artifact' || ref.id !== attachmentId || ref.filename === undefined) return;
        if (ref.filePath === undefined || ref.filePath === artifactAttachmentRelativePath(ref.id, ref.filename)) {
          blocked({kind: 'artifact', id: ref.id, filename: ref.filename}, source);
        }
      };
      const checkBody = (markdown: string, source: string, path?: string) => {
        for (const url of markdownResourceUrls(markdown)) check(url, source);
        if (!attachmentId || !path) return;
        const baseFile = relative(this.dataDir, path).split(sep).join('/');
        for (const ref of extractContentReferences(markdown, baseFile, roots, fileAlias, {localAuthority: authority})) {
          checkAttachment(ref, source);
        }
      };
      const sources = snapshot.getArtifactReferenceSources();
      for (const source of sources) {
        const target = attachmentId ? parseResourceUrl(source.handle)?.target : undefined;
        const path = target?.kind === 'entry' ? snapshot.getEntryFile(target.id)
          : target?.kind === 'project' ? snapshot.getProjectFile(target.id)
            : target?.kind === 'action' ? snapshot.getActionFile(target.id)
              : target?.kind === 'artifact' ? snapshot.getArtifactFile(target.id) : undefined;
        checkBody(source.handle === sourceUrl ? body : source.markdown, source.handle, path);
      }
      if (sourceUrl !== instanceUrl && !sources.some(source => source.handle === sourceUrl)) checkBody(body, sourceUrl);
      if (instance) {
        checkBody(instance.body, instanceUrl, join(this.dataDir, MANIFEST_FILE));
        for (const section of instance.manifest.config?.webapp?.sidebar ?? []) for (const item of section.items) {
          const value = item.timeline ?? item.entity;
          check(value ? parseResourceUrl(value) : undefined, instanceUrl);
          if (attachmentId && value && fileAlias) {
            for (const ref of extractSidebarContentReferences(value, authority, fileAlias, false)) {
              checkAttachment(ref, instanceUrl);
            }
          }
        }
      }
    } finally {
      snapshot.close();
    }
  }

  assertArtifactAttachmentAddressesAvailable(id: string, filenames: readonly string[], prospectiveBody: string): void {
    if (!filenames.length) return;
    const removed = new Set(filenames);
    this.assertResourceAddressesAvailable(formatResourceUrl({target: {kind: 'artifact', id}}), prospectiveBody,
      target => target.kind === 'artifact' && target.id === id && target.filename !== undefined && removed.has(target.filename),
      undefined, id);
  }

  private assertAutomationAddressesAvailable(before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined,
    sourceUrl: string, body: string, projectId?: string, nextInstance?: ParseResult<InstanceRecord>): void {
    const removed = new Set(Object.keys(before ?? {}).filter(name => !Object.hasOwn(after ?? {}, name)));
    if (removed.size) this.assertResourceAddressesAvailable(sourceUrl, body,
      target => target.kind === 'automation' && target.projectId === projectId && removed.has(target.name), nextInstance);
  }

  // Manifest writes publish the same serialized value into the loaded cache.
  // Source enumeration and history rebinding remain lifecycle work.
  saveInstance(serialized: string, fields: readonly string[], original?: string): void {
    const file = join(this.dataDir, MANIFEST_FILE);
    assertManagedPath(this.dataDir, file, 'file');
    const previous = this.getManifest().id;
    const parsed = parseInstanceRecord(serialized);
    const instance = parsed.value;
    const before = original ?? readManagedText(this.dataDir, file);
    if (serialized !== before && fields.some(field => field === 'automations' || field === 'automationEdits')) {
      const previous = parseInstanceRecord(before).value.manifest.automations;
      this.assertAutomationAddressesAvailable(previous, instance.manifest.automations, 'aside:/', instance.body, undefined, parsed);
    }
    if (serialized !== before) persistMutationWrite(this, {kind: 'instance', id: previous, effect: 'UPDATED', path: file, fields: [...fields]},
      () => writeFileCrashSafe(file, serialized, this.dataDir));
    try {
      const issues = this.issues.filter(issue => issue.file !== MANIFEST_FILE && issue.file !== file);
      issues.push(...parsed.issues.map(issue => ({...issue, file: MANIFEST_FILE})));
      if (instance.manifest.id !== previous) {
        // A preserved external id edit changes the recurrence-history key.
        // Until its owner refreshes, no recurrence mutation may use the old key.
        this.recurrenceHistoryError = 'Instance identity changed; wait for lifecycle reconciliation before updating recurrence.';
        if (!issues.some(issue => issue.code === 'rebuild_failed')) issues.push({
          severity: 'error', code: 'rebuild_failed', message: this.recurrenceHistoryError,
        });
      }
      this.core.upsertInstance(instance);
      if (previous !== instance.manifest.id) this.localResourceAuthority = undefined;
      this.issues = issues;
      this.publishSourceChange();
    } catch (error) {
      this.recordRebuildFailure(error);
      throw error;
    }
  }

  // Write a project to its file and into memory. `file` is its absolute path.
  saveProject(id: string, frontMatter: ProjectFrontMatter, body: string | undefined, file: string, fields?: readonly string[], automationEdits?: AutomationEdits, relatedProjectEdits?: RelatedProjectEdits): void {
    assertManagedPath(this.dataDir, file, 'file', true);
    const serialized = serializeProject(frontMatter, body, file, fields, automationEdits, relatedProjectEdits);
    const persisted = parseProjectFile(serialized).value;
    const source = this.readSource(file);
    if (source !== undefined && (fields === undefined || fields.includes('automations') || automationEdits)) {
      this.assertAutomationAddressesAvailable(parseProjectFile(source).value.frontMatter.automations, persisted.frontMatter.automations,
        formatResourceUrl({target: {kind: 'project', id}}), persisted.body, id);
    }
    mkdirSync(dirname(file), { recursive: true });
    if (source !== serialized) persistMutationWrite(this, {kind: 'project', id, effect: existsSync(file) ? 'UPDATED' : 'CREATED', path: file},
      () => writeFileCrashSafe(file, serialized, this.dataDir));
    this.core.upsertEntity('project', id, persisted);
    this.invalidateSnapshots();
    this.files.projects.set(id, file);
    this.buildRelationships();
  }

  getOccurrenceOriginals(template: string): ReadonlySet<string> {
    return new Set([...this.getActions().values()].flatMap(action => action.frontMatter.occurrence?.template === template ? [action.frontMatter.occurrence.original] : []));
  }

  assertRecurrenceChange(id: string, recurrence: RecurrenceSchedule[] | undefined): void {
    if (this.recurrenceHistoryError && (recurrence || this.getAction(id)?.frontMatter.recurrence)) throw new Error(this.recurrenceHistoryError);
    const before = this.recurrenceHistory.get(id);
    if (before === undefined || JSON.stringify(before) === JSON.stringify(recurrence)) return;
    assertRecurrenceUpdate(before, recurrence, new Date(), this.getOccurrenceOriginals(id));
  }

  // Write an action to its file and into memory. `file` is its absolute path.
  saveAction(id: string, frontMatter: ActionFrontMatter, body: string | undefined, file: string, fields?: readonly string[]): void {
    assertManagedPath(this.dataDir, file, 'file', true);
    const serialized = serializeAction(frontMatter, body, file, fields);
    const parsed = parseActionFile(serialized);
    const declarationIssue = parsed.issues.find(issue => issue.code === 'invalid_recurrence' || issue.code === 'invalid_occurrence'
      || issue.code === 'wrong_type' && ['scheduled', 'deadline', 'timezone', 'duration'].includes(issue.field ?? ''));
    if (declarationIssue) throw new Error(declarationIssue.message);
    const persisted = parsed.value;
    // Untouched fields can come from a newer external edit. Validate and accept
    // exactly the recurrence/provenance that will be persisted, not stale input.
    frontMatter = persisted.frontMatter;
    assertScheduling(frontMatter);
    const previous = this.getAction(id)?.frontMatter;
    if (frontMatter.recurrence !== undefined) {
      frontMatter.recurrence = assertRecurrence(frontMatter.recurrence);
      assertTemplateOnly(frontMatter);
    }
    this.assertRecurrenceChange(id, frontMatter.recurrence);
    if ((previous?.recurrence !== undefined || this.recurrenceHistory.has(id)) && frontMatter.recurrence === undefined) {
      throw clearedTemplateError([...this.getActions().values()].some(action => action.frontMatter.occurrence?.template === id));
    }
    if (frontMatter.occurrence) {
      frontMatter.occurrence = assertOccurrence(frontMatter.occurrence);
      if (!this.getAction(frontMatter.occurrence.template)?.frontMatter.recurrence) throw new Error('Occurrence template is missing or is not a recurrence template.');
      if (previous?.occurrence && JSON.stringify(previous.occurrence) !== JSON.stringify(frontMatter.occurrence)) throw new Error('Occurrence provenance is immutable.');
      for (const [otherId, other] of this.getActions()) if (otherId !== id && other.frontMatter.occurrence && occurrenceKey(other.frontMatter.occurrence) === occurrenceKey(frontMatter.occurrence)) throw new Error(`Occurrence is already saved as ${otherId}.`);
    } else if (previous?.occurrence) throw new Error('Occurrence provenance cannot be removed.');
    const occurrence = frontMatter.occurrence;
    const inherited = !previous && occurrence ? this.getAction(occurrence.template)?.frontMatter.delegation : undefined;
    const clearingDelegation = (previous?.delegation !== undefined || inherited !== undefined) && frontMatter.delegation === undefined;
    const changedRecurrence = previous?.recurrence !== undefined && JSON.stringify(previous.recurrence) !== JSON.stringify(frontMatter.recurrence);
    if (clearingDelegation || changedRecurrence) {
      const originalBySavedAction = this.getOccurrenceOriginals(id);
      const before = changedRecurrence ? previous!.recurrence!.map(schedule => new CompiledRecurrence(schedule)) : [];
      const after = changedRecurrence ? frontMatter.recurrence!.map(schedule => new CompiledRecurrence(schedule)) : [];
      this.assertResourceAddressesAvailable(formatResourceUrl({target: {kind: 'action', id}}), persisted.body, target => {
        if (target.kind === 'delegation' && clearingDelegation
          && (target.original === undefined ? target.actionId === id
            : occurrence ? target.actionId === occurrence.template && target.original === occurrence.original
              : target.actionId === id && !originalBySavedAction.has(target.original))) return true;
        if (!changedRecurrence) return false;
        const original = target.kind === 'occurrence' && target.templateId === id ? target.original
          : target.kind === 'delegation' && target.actionId === id ? target.original : undefined;
        return original !== undefined && !originalBySavedAction.has(original)
          && before.some(rule => rule.contains(id, original)) && !after.some(rule => rule.contains(id, original));
      });
    }
    mkdirSync(dirname(file), { recursive: true });
    const accepted = new Map(this.recurrenceHistory);
    if (frontMatter.recurrence) accepted.set(id, structuredClone(frontMatter.recurrence));
    else accepted.delete(id);
    const historyChanged = JSON.stringify([...accepted]) !== JSON.stringify([...this.recurrenceHistory]);
    // Persist before acknowledging the record write, so a restart cannot forget
    // a successfully accepted schedule. A failed record write retains the old
    // baseline. A crash between the two writes errs toward a history diagnostic.
    if (historyChanged) writeRecurrenceHistory(this.recurrenceHistoryFile!, accepted, this.pendingRecurrenceDeletions);
    try { persistMutationWrite(this, {kind: 'action', id, effect: existsSync(file) ? 'UPDATED' : 'CREATED', path: file},
      () => writeFileCrashSafe(file, serialized, this.dataDir)); }
    catch (error) {
      if (historyChanged) try { writeRecurrenceHistory(this.recurrenceHistoryFile!, this.recurrenceHistory, this.pendingRecurrenceDeletions); }
      catch (rollbackError) {
        recordMutationChange(this, {kind: 'recurrenceHistory', id, effect: 'UPDATED', path: this.recurrenceHistoryFile!});
        recordMutationFailure(this, {kind: 'recurrenceHistory', id, path: this.recurrenceHistoryFile!, message: (rollbackError as Error).message});
        this.recurrenceHistoryError = `Cannot restore accepted recurrence history after a failed record write: ${(rollbackError as Error).message}`;
        this.issues = [...this.issues, { severity: 'error', code: 'recurrence_history_changed', message: this.recurrenceHistoryError, file, field: 'recurrence' }];
        throw new Error(`${(error as Error).message}. ${this.recurrenceHistoryError}`, { cause: error });
      }
      throw error;
    }
    this.recurrenceHistory = accepted;
    this.core.upsertEntity('action', id, persisted);
    this.invalidateSnapshots();
    this.files.actions.set(id, file);
    this.buildRelationships();
  }

  saveArtifact(id: string, frontMatter: ArtifactFrontMatter, body: string | undefined, file: string, fields?: readonly string[]): void {
    assertManagedPath(this.dataDir, file, 'file', true);
    mkdirSync(dirname(file), { recursive: true });
    observeArtifactAttachments(this.dataDir, id, frontMatter);
    const serialized = serializeArtifact(frontMatter, body, file, fields);
    const persisted = parseArtifactFile(serialized).value;
    persistMutationWrite(this, {kind: 'artifact', id, effect: existsSync(file) ? 'UPDATED' : 'CREATED', path: file},
      () => writeFileCrashSafe(file, serialized, this.dataDir));
    this.core.upsertEntity('artifact', id, persisted);
    this.invalidateSnapshots();
    this.files.artifacts.set(id, file);
    this.buildRelationships();
  }

  refreshArtifactAttachments(id: string): void {
    const artifact = this.artifacts.get(id);
    const file = this.files.artifacts.get(id);
    if (!artifact || !file) throw new Error(`Artifact "${id}" not found.`);
    try {
      reconcileArtifactAttachments(this.dataDir, id, artifact, file, this, this.attachmentMetadata);
      const persisted = parseArtifactFile(readManagedText(this.dataDir, file)).value;
      // Inventory is authoritative even when malformed metadata prevented a
      // rewrite. Retain that overlay while refreshing newer name/body edits.
      if (artifact.frontMatter.attachments?.length) persisted.frontMatter.attachments = artifact.frontMatter.attachments;
      else delete persisted.frontMatter.attachments;
      this.core.upsertEntity('artifact', id, persisted);
    } finally {
      // Reconciliation can change memory before a filesystem operation fails.
      this.invalidateSnapshots();
    }
    this.buildRelationships();
  }

  // Write a weekly file (already rendered by the caller, which owns the entry-block
  // layout) and upsert its entry into memory, keyed by created timestamp.
  // Parse the rendered block so preserved external link edits are also reflected
  // in relationships immediately, before the watcher sees the file.
  saveEntry(created: string, file: string, content: string | ((source: string | undefined) => string)): void {
    assertManagedPath(this.dataDir, file, 'file', true);
    const weeklyContent = typeof content === 'function' ? this.prepareSourceMutation(file, content) : content;
    const entry = parseWeeklyFile(weeklyContent, basename(file)).value.entries.find(entry => entry.meta.created === created);
    if (!entry) throw new Error(`Cannot save entry "${created}" — not found in the rendered weekly file.`);
    mkdirSync(dirname(file), { recursive: true });
    persistMutationWrite(this, {kind: 'entry', id: created, effect: this.files.notes.has(created) ? 'UPDATED' : 'CREATED', path: file},
      () => writeFileCrashSafe(file, weeklyContent, this.dataDir));
    this.core.upsertEntry(entry);
    this.invalidateSnapshots();
    this.files.notes.set(created, file);
    this.buildRelationships();
  }

  // Prepend a new item (newest first) to the year index beside `file`, on disk and
  // in memory. `kind` is the entity's subdir. The entity's own write created the
  // directory, so this only appends. Descriptions are made single-line here (and
  // in setIndexEntry) — the two places one enters an index.
  addIndexEntry(kind: IndexKind, file: string, id: string, description: string): void {
    const desc = oneLineDescription(description);
    const indexFile = join(dirname(file), 'index.yaml');
    persistMutationWrite(this, {kind: 'index', id, effect: 'CREATED', path: indexFile, fields: ['description']},
      () => prependIndex(indexFile, id, desc, this.dataDir));
    this.indexes[kind].unshift({ id, description: desc });
    this.invalidateSnapshots(kind);
    this.publishSourceChange();
  }

  // Update an existing index item's description in place, on disk and in memory.
  // The index lives beside the entity's own file, so its path resolves from the
  // file the entity was loaded from. No-op when the item is absent (matches
  // updateIndexDescription on disk); returns whether the description was saved,
  // so the update tools can say when a description was not persisted.
  setIndexEntry(kind: IndexKind, id: string, description: string): boolean {
    const desc = oneLineDescription(description);
    const file = this.files[kind].get(id);
    const item = this.indexes[kind].find((it) => it.id === id);
    if (!file || !item) {
      recordMutationFailure(this, {kind: 'index', id, fields: ['description'], message: 'Description not saved: index entry is missing. Run aside instance validate.'});
      return false;
    }
    const indexFile = join(dirname(file), 'index.yaml');
    let saved: boolean;
    try { saved = updateIndexDescription(indexFile, id, desc, this.dataDir); }
    catch (error) {
      recordMutationFailure(this, {kind: 'index', id, path: indexFile, fields: ['description'], message: errorMessage(error)});
      throw error;
    }
    if (!saved) {
      recordMutationFailure(this, {kind: 'index', id, path: indexFile, fields: ['description'], message: 'Description not saved: index entry is unavailable or could not be safely updated. Run aside instance validate.'});
      // The loaded entry was present, but its source no longer supports this
      // update. Fence its old hash so lifecycle repairs the observed drift.
      this.invalidateSnapshots(kind);
      return false;
    }
    recordMutationChange(this, {kind: 'index', id, effect: 'UPDATED', path: indexFile, fields: ['description']});
    item.description = desc;
    this.invalidateSnapshots(kind);
    this.publishSourceChange();
    return true;
  }

  // The watcher notifies lifecycle of external edits. Lifecycle owns debounce,
  // reconciliation and delivery; source writes publish their own state above.
  watch(onInvalidated: () => void): void {
    if (typeof onInvalidated !== 'function') throw new Error('Source watching requires a lifecycle invalidation owner.');
    this.onSourceInvalidated = onInvalidated;
    if (this.watcher) return;
    const watchedRoot = assertManagedPath(this.dataDir, this.dataDir, 'directory');
    const watcher = this.watcher = chokidarWatch(watchedRoot, {
      // Hidden files *inside* the data dir. Matching the absolute path would
      // ignore everything when the instance lives under a dot-directory.
      ignored: (path: string, stats?: Stats) => {
        // The reader's lowercase paths also resolve case aliases on macOS.
        const parts = relative(watchedRoot, path).toLowerCase().split(sep);
        if (parts.length === 1 && parts[0] === '.aside') return false;
        if (parts.some(part => part.startsWith('.'))) return true;
        if (parts.length === 1 && (parts[0] === '' || parts[0] === MANIFEST_FILE)) return false;
        // Match the reader's layout without walking unrelated user files.
        // Attachment directories have their own bounded metadata polling below.
        if (!['notes', 'projects', 'actions', 'artifacts'].includes(parts[0])) return true;
        if (parts.length === 1) return false;
        if (!/^\d{4}$/.test(parts[1])) return true;
        if (parts.length === 2) return false;
        return parts.length > 3 || stats?.isDirectory() === true ||
          (!parts[2].endsWith('.md') && parts[2] !== 'index.yaml');
      },
      ignoreInitial: true,
      followSymlinks: false,
      persistent: true,
    });
    watcher.on('all', () => this.scheduleRebuild());
    // Native watches attach after the initial scan. Rescan its directories
    // after readiness so records created in that gap remain watched.
    watcher.once('ready', () => {
      if (this.watcher !== watcher) return;
      watcher.add(Object.keys(watcher.getWatched()).filter(path => path === watchedRoot || path.startsWith(watchedRoot + sep)));
      this.scheduleRebuild();
    });
    watcher.on('error', error => {this.recordRebuildFailure(error); this.scheduleRebuild();});
    this.refreshAttachmentWatches();
  }

  private scheduleRebuild(): void {
    this.onSourceInvalidated?.();
  }

  // Poll each immediate attachment folder for additions/removals, and selected
  // files for content changes. No recursive walk or binary-content read occurs.
  private refreshAttachmentWatches(): void {
    if (!this.watcher) return;
    const files = new Set(this.referencedArtifactFiles.flatMap(handle => {
      const ref = parseArtifactHandle(handle);
      return ref?.filename && this.artifacts.has(ref.id)
        ? [artifactAttachmentPath(this.dataDir, ref.id, ref.filename)] : [];
    }));
    for (const id of this.artifacts.keys()) {
      try { files.add(dirname(artifactAttachmentPath(this.dataDir, id, 'attachment'))); }
      catch { /* malformed IDs are reported by the reader/validator */ }
    }
    for (const file of this.attachmentWatches.keys()) {
      if (!files.has(file)) {
        this.attachmentWatches.delete(file);
      }
    }
    for (const file of files) {
      this.attachmentWatches.set(file, attachmentStat(this.dataDir, file));
    }
    if (!this.attachmentWatches.size) {
      clearInterval(this.attachmentPoll);
      this.attachmentPoll = undefined;
    } else if (!this.attachmentPoll) {
      this.attachmentPoll = setInterval(() => {
        let changed = false;
        for (const [file, previous] of this.attachmentWatches) {
          const current = attachmentStat(this.dataDir, file);
          if (attachmentChanged(current, previous)) {
            this.attachmentWatches.set(file, current);
            changed = true;
          }
        }
        if (changed) this.scheduleRebuild();
      }, ATTACHMENT_POLL_INTERVAL_MS);
    }
  }

  close(): void {
    this.watcher?.close();
    this.watcher = null;
    this.onSourceInvalidated = undefined;
    clearInterval(this.attachmentPoll);
    this.attachmentPoll = undefined;
    this.attachmentWatches.clear();
    this.readCache.clear();
    this.attachmentMetadata.clear();
  }

  // Read the manifest, entries, entities, and their indexes into fresh
  // structures via the shared reader — the single place that walks the on-disk
  // layout. Each loaded file carries its parse issues, which `take` records
  // tagged with the file's relative path. Nothing here touches the instance
  // fields, so a throw leaves the store as it was.
  private load(reconcile: boolean, options?: ManagedReadOptions): Loaded {
    const issues: ParseIssue[] = [];
    // Unwrap a parse result, recording its issues against the originating file.
    const take = <T>(result: ParseResult<T>, file: string): T => {
      for (const issue of result.issues) issues.push({ ...issue, file });
      return result.value;
    };
    const duplicate = (file: string, label: string, previousFile: string) => issues.push({
      severity: 'error', code: 'duplicate_record_id', file,
      message: `${label} is also present in ${relative(this.dataDir, previousFile)}. Repair the duplicate before deleting records.`,
    });
    // Entities keyed by id, each with the absolute path it was loaded from.
    const entities = <T>(files: InstanceFile<T>[], read: (file: InstanceFile<T>) => T = (file) => take(file, file.relPath)) => {
      const values = new Map<string, T>();
      const paths = new Map<string, string>();
      for (const file of files) {
        const previous = paths.get(file.id);
        if (previous) duplicate(file.relPath, `Record ID "${file.id}"`, previous);
        values.set(file.id, read(file));
        paths.set(file.id, join(this.dataDir, file.relPath));
      }
      return { values, paths };
    };
    const index = (files: InstanceFile<IndexItem[]>[]): IndexItem[] => [...files].reverse().flatMap((file) => take(file, file.relPath));

    const instance = take(readInstanceRecordResult(this.dataDir, options), MANIFEST_FILE);
    const data = readInstanceData(this.dataDir, this.readCache, options);
    // Files the reader could not read at all (permissions, races with external
    // edits) surface the same way parse issues do — the agent must know when a
    // query is answering from a partial load.
    issues.push(...data.errors);

    const weeks = new Map<string, Entry[]>();
    const weekPaths = new Map<string, string>();
    const entryFiles = new Map<string, string>();
    for (const wf of data.weeks) {
      const parsed = take(wf, wf.relPath);
      const filePath = join(this.dataDir, wf.relPath);
      const previousWeek = weekPaths.get(wf.id);
      if (previousWeek) duplicate(wf.relPath, `Weekly file "${wf.name}"`, previousWeek);
      weekPaths.set(wf.id, filePath);
      weeks.set(wf.id, parsed.entries);
      for (const e of parsed.entries) {
        const id = e.meta.created;
        const previous = entryFiles.get(id);
        if (previous) duplicate(wf.relPath, `Entry ID "${id}"`, previous);
        entryFiles.set(id, filePath);
      }
    }
    const noteIndex = index(data.noteIndexes);
    const projects = entities(data.projects);
    const projectIndex = index(data.projectIndexes);
    const actions = entities(data.actions);
    const actionIndex = index(data.actionIndexes);
    const artifacts = entities(data.artifacts, (af) => {
      let result: ParseResult<Artifact> = af;
      try {
        const file = join(this.dataDir, af.relPath);
        if (!reconcile) observeArtifactAttachments(this.dataDir, af.id, result.value.frontMatter);
        else if (reconcileArtifactAttachments(this.dataDir, af.id, result.value, file, this, this.attachmentMetadata)) {
          result = parseArtifactFile(readManagedText(this.dataDir, file));
        }
      } catch (error) {
        issues.push({ severity: 'error', code: 'artifact_attachment_index_error', file: af.relPath,
          message: `Attachment index could not be reconciled: ${errorMessage(error)}` });
      }
      return take(result, af.relPath);
    });
    const artifactFiles = new Set(data.artifacts.map(file => join(this.dataDir, file.relPath)));
    for (const file of this.attachmentMetadata.keys()) if (!artifactFiles.has(file)) this.attachmentMetadata.delete(file);
    const artifactIndex = index(data.artifactIndexes);

    return {
      weeks, projects: projects.values, actions: actions.values, artifacts: artifacts.values,
      indexes: { notes: noteIndex, projects: projectIndex, actions: actionIndex, artifacts: artifactIndex },
      files: { notes: entryFiles, projects: projects.paths, actions: actions.paths, artifacts: artifacts.paths },
      instance, issues,
    };
  }

  // Validate selected attachment targets, then derive the authored record graph.
  // Recomputed after writes and external edits.
  private buildRelationships(): void {
    this.attachmentFiles = new Map([...this.artifacts].map(([id, artifact]) =>
      [id, readAttachmentFiles(this.dataDir, id, artifact.frontMatter.attachments ?? [])]));
    const sources = artifactReferenceSources(this.core.getRecords());
    const checkout = checkoutInfo(this.dataDir);
    this.localResourceAuthority = !this.qualifiedResourceScopeConfirmed || checkout.worktree?.linked || checkout.error || !isInstanceId(this.manifest.id)
      ? undefined : this.manifest.id;
    const authority = this.localResourceAuthority;
    const traversed = collectArtifactReferenceSources(this.dataDir, sources, this.artifacts, undefined, authority);
    this.referencedArtifactFiles = traversed.attachments;
    this.refreshAttachmentWatches();
    this.issues = this.issues.filter(sourceDiagnostic);
    const sourceFile = (handle: string): string => {
      const target = parseResourceUrl(handle)?.target;
      if (target?.kind === 'entry') return this.files.notes.get(target.id) ?? handle;
      if (target?.kind === 'project') return this.files.projects.get(target.id) ?? handle;
      if (target?.kind === 'action') return this.files.actions.get(target.id) ?? handle;
      const ref = parseArtifactHandle(handle);
      if (!ref) return handle;
      if (ref.filename === undefined) return this.files.artifacts.get(ref.id) ?? handle;
      return artifactAttachmentPath(this.dataDir, ref.id, ref.filename);
    };
    this.issues = [...this.issues, ...traversed.issues.map(issue => ({ ...issue, file: relative(this.dataDir, sourceFile(issue.file!)) }))];
    this.core.deriveRelations(traversed.sources, new Set(traversed.availableAttachments), authority);
    this.invalidateSnapshots();
    this.publishSourceChange();
  }
}
