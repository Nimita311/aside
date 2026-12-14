import { assertRecurrence, assertOccurrence, projectionId, recurrenceIssues, resolveProjection } from './recurrence.js';
import { resultProjectReferences, type AutomationDeclarations } from './automation.js';
import { existsSync } from 'node:fs';
import { isWallMinute, schedulingIssues } from './scheduling.js';
import { assertLocationHandle } from './location-reference.js';
import { join, resolve } from 'node:path';
import type {
  CheckResult,
  ValidationResult,
  Entry,
  Project,
  Action,
  Artifact,
  ParseIssue,
  IndexItem,
  WeeklyValue,
} from './types.js';
import { extractEntryBlocks, parseEntryBlock } from './parser.js';
import { isAsideDir, MANIFEST_FILE, readInstanceRecordResult, readManifestResult } from './instance.js';
import { readInstanceData } from './reader.js';
import type { InstanceFile, InstanceData } from './reader.js';
import { assertArtifactId, assertAttachmentFilename, artifactHandle, artifactAttachmentRelativePath, parseArtifactHandle, collectArtifactReferenceSources, listArtifactAttachments } from './artifact.js';
import { readReferenceRoots } from './attachment-metadata.js';
import { contentReferenceHandle, extractContentReferences } from './content-reference.js';
import { formatResourceUrl, isLocalResourceUrl, markdownResourceUrls, type ResourceTarget } from './resource-url.js';
import { checkoutInfo } from './worktree.js';
import { contentAttachmentPath } from './content-attachment.js';
import { weekFilePath } from './record-reference.js';
import { parseRegions } from './regions.js';
import { errorMessage } from './error.js';

// The validator reads the instance through the same `readInstanceData` the MCP
// Store uses, so the two can never disagree about which files count or what a
// missing index means. Validation uses the parsed values and diagnostics. Artifact references
// resolve the supporting files selected by an inline handle or implicit content.

type WeekFile = InstanceFile<WeeklyValue>;
type ProjFile = InstanceFile<Project>;
type ActFile = InstanceFile<Action>;
type ArtFile = InstanceFile<Artifact>;
type NamedFile = ProjFile | ActFile | ArtFile;

function isMonday(dateStr: string): boolean {
  const d = new Date(dateStr + 'T00:00:00');
  return !isNaN(d.getTime()) && d.getDay() === 1;
}

// The required-field checks below derive "what's missing" from the parser's
// own issues, so they cannot drift from how the Store actually reads a file.
function missingFields(issues: ParseIssue[], fields: string[]): string[] {
  return issues
    .filter((i) => i.code === 'missing_field' && i.field != null && fields.includes(i.field))
    .map((i) => i.field!);
}

function checkRecurrence(actions: ActFile[]): CheckResult {
  const details = recurrenceIssues(new Map(actions.map(a => [a.id, a.value])));
  for (const file of actions) try {
    if (file.value.frontMatter.recurrence) assertRecurrence(file.value.frontMatter.recurrence);
    if (file.value.frontMatter.occurrence) assertOccurrence(file.value.frontMatter.occurrence);
  } catch (error) { details.push(`${file.name}: ${(error as Error).message}`); }
  return { name: 'Action recurrence and provenance are valid', passed: !details.length, details };
}

function checkScheduling(actions: ActFile[]): CheckResult {
  const details = actions.flatMap(file => schedulingIssues(file.value.frontMatter).map(issue => `${file.name}: ${issue}`));
  return { name: 'Action scheduling fields are valid', passed: details.length === 0, details };
}

function checkActionLocations(actions: ActFile[]): CheckResult {
  const details: string[] = [];
  for (const file of actions) if (file.value.frontMatter.location !== undefined) {
    try { assertLocationHandle(file.value.frontMatter.location); }
    catch (error) { details.push(`${file.name}: ${(error as Error).message}`); }
  }
  return { name: 'Action locations are valid location handles', passed: details.length === 0, details };
}

// --- Format checks ---

function checkCreatedFormat(weeks: WeekFile[]): CheckResult {
  const issues: string[] = [];
  for (const wf of weeks) {
    const blocks = extractEntryBlocks(wf.content);
    for (let i = 0; i < blocks.length; i++) {
      const created = parseEntryBlock(blocks[i]).value.created;
      if (created && !isWallMinute(created)) {
        issues.push(`${wf.name} entry ${i + 1}: '${created}'`);
      }
    }
  }
  return { name: 'Created timestamps are ISO 8601 minute precision', passed: issues.length === 0, details: issues };
}

function checkWeeklyFilenames(weeks: WeekFile[]): CheckResult {
  const issues: string[] = [];
  for (const wf of weeks) {
    const dateStr = wf.id;
    if (!isMonday(dateStr)) {
      issues.push(`${wf.name} is not a Monday`);
    }
  }
  return { name: 'Weekly filenames are Monday dates', passed: issues.length === 0, details: issues };
}

function checkWeeklyFrontMatter(weeks: WeekFile[]): CheckResult {
  const issues: string[] = [];
  for (const wf of weeks) {
    const missing = missingFields(wf.issues, ['week', 'week_start', 'week_end']);
    if (missing.length > 0) {
      issues.push(`${wf.name}: missing ${missing.join(', ')}`);
    }
  }
  return { name: 'Weekly files have required front matter', passed: issues.length === 0, details: issues };
}

// Projects and actions share the `YYYY-MM-DD-<slug>.md` filename rule
// (design/project.md, design/action.md) — one check per entity kind.
function checkEntityFilenames(files: (ProjFile | ActFile)[], entityType: string): CheckResult {
  const issues: string[] = [];
  for (const f of files) {
    if (!/^\d{4}-\d{2}-\d{2}-.+\.md$/.test(f.name)) {
      issues.push(f.name);
    }
  }
  return { name: `${entityType} filenames have date prefix`, passed: issues.length === 0, details: issues };
}

// Named entities share the `YYYY-MM-DD-<slug>` filename rule; the entity type
// only labels the result.
function checkCreatedMatch(files: NamedFile[], entityType: string): CheckResult {
  const issues: string[] = [];
  for (const f of files) {
    const created = f.value.frontMatter.created;
    const stem = f.id;
    const nameMatch = stem.match(/^(\d{4}-\d{2}-\d{2})-/);
    if (nameMatch && created) {
      if (nameMatch[1] !== created.slice(0, 10)) {
        issues.push(`${f.name}: date code ${nameMatch[1]} != created ${created.slice(0, 10)}`);
      }
    }
  }
  return { name: `${entityType} date codes match created dates`, passed: issues.length === 0, details: issues };
}

function checkReverseChronological(weeks: WeekFile[]): CheckResult {
  const issues: string[] = [];
  for (const wf of weeks) {
    const blocks = extractEntryBlocks(wf.content);
    const timestamps = blocks.map(block => parseEntryBlock(block).value.created).filter(Boolean);
    for (let i = 0; i < timestamps.length - 1; i++) {
      if (timestamps[i] < timestamps[i + 1]) {
        issues.push(`${wf.name}: '${timestamps[i]}' before '${timestamps[i + 1]}'`);
        break;
      }
    }
  }
  return { name: 'Entries in reverse chronological order', passed: issues.length === 0, details: issues };
}

// --- Consistency checks ---

// Every id an entry links (`projects`/`actions` metadata) must have a file; the
// metadata key doubles as the check's label.
function checkReferencedExist(allEntries: Entry[], ids: Set<string>, key: 'projects' | 'actions'): CheckResult {
  const missing: string[] = [];
  for (const entry of allEntries) {
    for (const id of entry.meta[key] || []) {
      if (!ids.has(id)) missing.push(`${weekFilePath(entry.weekFile)}: ${formatResourceUrl({target: {kind: 'entry', id: entry.meta.created}})} references missing ${key === 'projects' ? 'project' : 'action'} ${id}`);
    }
  }
  return { name: `Referenced ${key} have files`, passed: missing.length === 0, details: [...new Set(missing)] };
}

// A saved occurrence takes its context from its template, so it needs no entry
// tag of its own.
function checkActionsReferenced(actions: ActFile[], referencedActions: Set<string>): CheckResult {
  const unreferenced = actions
    .filter((a) => !a.value.frontMatter.occurrence && !referencedActions.has(a.id))
    .map((a) => a.id)
    .sort();
  return {
    name: 'All action files referenced by entries',
    passed: unreferenced.length === 0,
    details: unreferenced,
  };
}

// The index checks compare the index against the files. A missing index file
// contributes no items (the reader skips it), so an empty `indexItems` means
// "nothing indexed" — identical to how the Store reads it. The comparison then
// fails only on a real mismatch (entries/files exist but aren't indexed, or
// vice versa), never merely because an index file is absent.
function checkNoteIndexCount(indexItems: IndexItem[], allEntries: Entry[]): CheckResult {
  if (indexItems.length !== allEntries.length) {
    return {
      name: 'Notes index count matches entries',
      passed: false,
      details: [`index has ${indexItems.length}, weekly files have ${allEntries.length}`],
    };
  }
  return { name: 'Notes index count matches entries', passed: true };
}

function checkNoteIndexIds(indexItems: IndexItem[], allEntries: Entry[]): CheckResult {
  const indexIds = new Set(indexItems.map((i) => i.id));
  const entryIds = new Set(allEntries.map((e) => e.meta.created));
  const onlyIndex = [...indexIds].filter((id) => !entryIds.has(id));
  const onlyFiles = [...entryIds].filter((id) => !indexIds.has(id));
  const issues: string[] = [];
  if (onlyIndex.length) issues.push(`In index but not files: ${onlyIndex.slice(0, 5).join(', ')}`);
  if (onlyFiles.length) issues.push(`In files but not index: ${onlyFiles.slice(0, 5).join(', ')}`);
  return { name: 'Notes index IDs match entries', passed: issues.length === 0, details: issues };
}

// Index and files must list exactly the same ids, both ways. Shared by the
// project and action indexes; `entityType` ('Project' | 'Action') labels the result.
function checkEntityIndexMatch(indexItems: { id: string }[], fileIds: Set<string>, entityType: string): CheckResult {
  const indexIds = new Set(indexItems.map((i) => i.id));
  const onlyIndex = [...indexIds].filter((n) => !fileIds.has(n));
  const onlyFiles = [...fileIds].filter((n) => !indexIds.has(n));
  const issues: string[] = [];
  if (onlyIndex.length) issues.push(`In index but no file: ${onlyIndex.join(', ')}`);
  if (onlyFiles.length) issues.push(`File but not in index: ${onlyFiles.join(', ')}`);
  return { name: `${entityType} index matches files`, passed: issues.length === 0, details: issues };
}

function checkNoDuplicateEntryIds(allEntries: Entry[]): CheckResult {
  const seen = new Map<string, string>();
  const duplicates: string[] = [];
  for (const entry of allEntries) {
    const id = entry.meta.created;
    if (seen.has(id)) {
      duplicates.push(`${id} in ${seen.get(id)} and ${entry.weekFile}.md`);
    } else {
      seen.set(id, `${entry.weekFile}.md`);
    }
  }
  return { name: 'No duplicate entry IDs', passed: duplicates.length === 0, details: duplicates };
}

function checkArtifactIdentity(files: ArtFile[]): CheckResult {
  const issues: string[] = [];
  for (const f of files) {
    const id = f.id;
    try {
      assertArtifactId(id);
    } catch (e) {
      issues.push(`${f.relPath}: ${errorMessage(e)}`);
    }
    if (f.relPath !== `artifacts/${id.slice(0, 4)}/${id}.md`) {
      issues.push(`${f.relPath}: record must be in its ID's creation year`);
    }
    if (!f.value.frontMatter.name.trim()) issues.push(`${f.relPath}: name must not be empty`);
    if (!isWallMinute(f.value.frontMatter.created)) {
      issues.push(`${f.relPath}: invalid created timestamp '${f.value.frontMatter.created}'`);
    }
  }
  return { name: 'Artifact identities and storage are valid', passed: issues.length === 0, details: issues };
}

function checkArtifactDuplicates(files: ArtFile[], indexes: InstanceFile<IndexItem[]>[]): CheckResult {
  const issues: string[] = [];
  for (const [kind, records] of [
    ['record', files.map((f) => ({ id: f.id, path: f.relPath }))],
    ['index item', indexes.flatMap((f) => f.value.map((item) => ({ id: item.id, path: f.relPath })))],
  ] as const) {
    const seen = new Map<string, string>();
    for (const { id, path } of records) {
      const previous = seen.get(id);
      if (previous) issues.push(`Duplicate ${kind} '${id}' in ${previous} and ${path}`);
      else seen.set(id, path);
    }
  }
  return { name: 'No duplicate artifact IDs', passed: issues.length === 0, details: issues };
}

// Compare each year independently: a globally matching set would still accept
// an index item misplaced in another year's index.
function checkArtifactIndexMatch(files: ArtFile[], indexes: InstanceFile<IndexItem[]>[]): CheckResult {
  const years = new Set([...files, ...indexes].map((f) => f.relPath.split('/')[1]));
  const issues: string[] = [];
  for (const year of [...years].sort()) {
    const fileIds = new Set(files.filter((f) => f.relPath.split('/')[1] === year).map((f) => f.id));
    const items = indexes.filter((f) => f.relPath.split('/')[1] === year).flatMap((f) => f.value);
    const check = checkEntityIndexMatch(items, fileIds, 'Artifact');
    for (const detail of check.details ?? []) issues.push(`artifacts/${year}/index.yaml: ${detail}`);
  }
  return { name: 'Artifact index matches files', passed: issues.length === 0, details: issues };
}

function checkArtifactAttachments(dataDir: string, files: ArtFile[]): CheckResult {
  const issues: string[] = [];
  for (const f of files) {
    const id = f.id;
    for (const issue of f.issues.filter(issue => issue.field === 'attachments')) {
      issues.push(`${f.relPath}: ${issue.message}`);
    }
    const indexed = f.value.frontMatter.attachments ?? [];
    const names = new Set<string>();
    for (const filename of indexed) {
      try { assertAttachmentFilename(filename); }
      catch (err) { issues.push(`${f.relPath}: ${errorMessage(err)}`); }
      if (names.has(filename)) issues.push(`${f.relPath}: Duplicate attachment '${filename}'`);
      names.add(filename);
    }
    try {
      const actual = new Set(listArtifactAttachments(dataDir, id));
      for (const filename of names) {
        if (!actual.has(filename)) issues.push(`${f.relPath}: Attachment indexed but no regular file: ${filename}`);
      }
      for (const filename of actual) {
        if (!names.has(filename)) issues.push(`${f.relPath}: Attachment file missing from attachments index: ${filename}`);
      }
    } catch (err) {
      issues.push(`${f.relPath}: ${errorMessage(err)}`);
    }
  }
  return { name: 'Artifact attachments index matches files', passed: issues.length === 0, details: issues };
}

// Every record that authors Markdown, with the file that holds it.
function recordSources(data: InstanceData): { handle: string; markdown: string; path: string }[] {
  return [
    ...data.weeks.flatMap(week => week.value.entries.map(entry => ({ handle: formatResourceUrl({target: {kind: 'entry', id: entry.meta.created}}), markdown: entry.content, path: week.relPath }))),
    ...(['project', 'action', 'artifact'] as const).flatMap(kind =>
      data[`${kind}s`].map(file => ({ handle: formatResourceUrl({target: {kind, id: file.id}}), markdown: file.value.body, path: file.relPath }))),
  ];
}

function referenceAuthority(dataDir: string): string | undefined {
  const checkout = checkoutInfo(dataDir);
  if (!checkout.error && !checkout.worktree?.linked) return readManifestResult(dataDir).value.id;
}

function checkArtifactReferences(dataDir: string, data: InstanceData): CheckResult {
  const sources = recordSources(data);
  const artifacts = new Map(data.artifacts.map((f) => [f.id, f.value]));
  const { issues } = collectArtifactReferenceSources(dataDir, sources, artifacts, undefined, referenceAuthority(dataDir));
  const paths = new Map(sources.map(source => [source.handle, source.path]));
  return {
    name: 'Artifact references and content files exist',
    passed: issues.length === 0,
    details: issues.map((issue) => {
      const attachment = issue.file ? parseArtifactHandle(issue.file) : undefined;
      let path = paths.get(issue.file ?? '') ?? issue.file;
      if (attachment?.filename !== undefined) {
        try { path = artifactAttachmentRelativePath(attachment.id, attachment.filename); } catch { /* Use the invalid authored handle. */ }
      }
      return `${path}: ${issue.message}`;
    }),
  };
}

function checkEntriesInCorrectWeek(weeks: WeekFile[]): CheckResult {
  const issues: string[] = [];
  for (const wf of weeks) {
    const mondayStr = wf.id;
    const monday = new Date(mondayStr + 'T00:00:00');
    if (isNaN(monday.getTime())) continue;
    const sunday = new Date(monday);
    sunday.setDate(sunday.getDate() + 6);

    for (const entry of wf.value.entries) {
      const entryDate = new Date(entry.meta.created.slice(0, 10) + 'T00:00:00');
      if (entryDate < monday || entryDate > sunday) {
        issues.push(`${wf.name}: entry ${entry.meta.created} outside week range`);
      }
    }
  }
  return { name: 'Entries in correct weekly file', passed: issues.length === 0, details: issues };
}

function checkWeeklyFrontMatterConsistency(weeks: WeekFile[]): CheckResult {
  const issues: string[] = [];
  for (const wf of weeks) {
    const meta = wf.value.meta;
    const stem = wf.id;
    if (meta.week_start && meta.week_start !== stem) {
      issues.push(`${wf.name}: week_start=${meta.week_start} != filename ${stem}`);
    }
    if (meta.week_start && meta.week_end) {
      const ws = new Date(meta.week_start + 'T00:00:00');
      const we = new Date(meta.week_end + 'T00:00:00');
      // Rounded because a DST transition inside the week makes the local-time
      // difference 6 days ± 1 hour.
      const diff = Math.round((we.getTime() - ws.getTime()) / (1000 * 60 * 60 * 24));
      if (diff !== 6) {
        issues.push(`${wf.name}: week_start to week_end is ${diff} days, expected 6`);
      }
    }
  }
  return { name: 'Weekly front matter is self-consistent', passed: issues.length === 0, details: issues };
}

// Direct-content references share the query scanner and resolve only actual
// records/indexed regular attachments. Metadata relations have separate checks.
function checkInlineMentions(dataDir: string, data: InstanceData): CheckResult {
  const issues: string[] = [];
  const instance = readInstanceRecordResult(dataDir).value;
  const sources = [...recordSources(data), {handle: 'aside:/', markdown: instance.body, path: MANIFEST_FILE}];
  const targets = new Map(sources.map(source => [source.handle, source.path]));
  const regions = new Map<string, Set<string>>();
  for (const source of sources) {
    if (source.handle === 'aside:/') continue;
    const parsed = parseRegions(source.markdown);
    for (const error of parsed.errors) issues.push(`${source.path}: ${source.handle} ${error}`);
    if (parsed.regions.length) regions.set(source.handle, new Set(parsed.regions.map(region => region.id)));
  }
  for (const artifact of data.artifacts) {
    for (const filename of [...new Set(artifact.value.frontMatter.attachments ?? [])].sort()) {
      let handle: string;
      try {
        handle = artifactHandle(artifact.id, filename);
        contentAttachmentPath(dataDir, artifact.id, filename);
        targets.set(handle, artifactAttachmentRelativePath(artifact.id, filename));
      } catch { continue; } // Attachment metadata checks explain unavailable files.
    }
  }
  const seen = new Set<string>();
  const roots = readReferenceRoots(dataDir);
  const localAuthority = referenceAuthority(dataDir);
  const actions = new Map(data.actions.map(file => [file.id, file.value]));
  const projects = new Map(data.projects.map(file => [file.id, file.value]));
  const savedOccurrences = new Map(data.actions.flatMap(file => file.value.frontMatter.occurrence
    ? [[projectionId(file.value.frontMatter.occurrence), file.value] as const] : []));
  const occurrence = (id: string) => savedOccurrences.get(id) ?? resolveProjection(actions, id);
  const resourceExists = (target: ResourceTarget): boolean => {
    if (target.kind === 'automation') {
      const jobs = target.projectId === undefined ? instance.manifest.automations : projects.get(target.projectId)?.frontMatter.automations;
      return Object.hasOwn(jobs ?? {}, target.name);
    }
    if (target.kind === 'delegation') {
      const owner = target.original === undefined ? actions.get(target.actionId)
        : occurrence(projectionId({template: target.actionId, original: target.original}));
      return owner?.frontMatter.delegation !== undefined;
    }
    return true;
  };
  for (const source of sources) {
    for (const url of markdownResourceUrls(source.markdown)) {
      if (!isLocalResourceUrl(url, localAuthority)) continue;
      if (url.region !== undefined) {
        const target = url.target;
        const found = target.kind === 'occurrence'
          ? parseRegions(occurrence(projectionId({template: target.templateId, original: target.original}))?.body ?? '')
            .regions.some(region => region.id === url.region)
          : regions.get(formatResourceUrl({target}))?.has(url.region);
        if (!found) {
          const issue = `${source.path}: ${source.handle} references missing region ${formatResourceUrl({target, region: url.region})}`;
          if (!seen.has(issue)) { seen.add(issue); issues.push(issue); }
        }
      }
      if (resourceExists(url.target)) continue;
      const issue = `${source.path}: ${source.handle} references missing ${url.target.kind} ${formatResourceUrl({target: url.target})}`;
      if (!seen.has(issue)) { seen.add(issue); issues.push(issue); }
    }
    for (const reference of extractContentReferences(source.markdown, source.path, roots, undefined, {localAuthority})) {
      if (reference.occurrence && occurrence(reference.id)) continue;
      let handle: string;
      try {
        handle = reference.kind === 'artifact' ? artifactHandle(reference.id, reference.filename) : contentReferenceHandle(reference);
      } catch (error) {
        const issue = `${source.path}: invalid ${reference.kind} reference ${reference.id}: ${(error as Error).message}`;
        if (!seen.has(issue)) { seen.add(issue); issues.push(issue); }
        continue;
      }
      if (!targets.has(handle) || reference.filePath !== undefined && targets.get(handle) !== reference.filePath) {
        const issue = `${source.path}: ${source.handle} references missing ${reference.filename === undefined ? reference.kind : 'attachment'} ${handle}${reference.filePath === undefined ? '' : ` (${reference.filePath})`}`;
        if (!seen.has(issue)) { seen.add(issue); issues.push(issue); }
      }
    }
  }
  return { name: 'Inline mentions reference existing entities', passed: issues.length === 0, details: issues };
}

function checkResultProjects(automations: AutomationDeclarations | undefined, projects: ProjFile[], projectIds: Set<string>): CheckResult {
  const details: string[] = [];
  function check(path: string, jobs?: AutomationDeclarations) {
    for (const {field, id} of resultProjectReferences(jobs)) {
      if (!projectIds.has(id)) details.push(`${path}: ${field} references missing project ${id}`);
    }
  }
  check(MANIFEST_FILE, automations);
  for (const file of projects) check(file.relPath, file.value.frontMatter.automations);
  return { name: 'Automation result projects exist', passed: !details.length, details };
}

// Both related_projects checks read the parsed front matter, not the raw text,
// so prose that happens to contain "project: x" can never trip them.
function checkRelatedProjects(projects: ProjFile[], projectIds: Set<string>): CheckResult {
  const issues: string[] = [];
  for (const pf of projects) {
    const stem = pf.id;
    for (const r of pf.value.frontMatter.related_projects ?? []) {
      if (r.project !== stem && !projectIds.has(r.project)) {
        issues.push(`${pf.relPath}: related project '${r.project}' not found`);
      }
    }
  }
  return { name: 'Related projects reference existing projects', passed: issues.length === 0, details: issues };
}

function checkNoSelfReferences(projects: ProjFile[]): CheckResult {
  const issues: string[] = [];
  for (const pf of projects) {
    const stem = pf.id;
    for (const r of pf.value.frontMatter.related_projects ?? []) {
      if (r.project === stem) {
        issues.push(`${pf.name}: references itself in related_projects`);
      }
    }
  }
  return { name: 'No self-references', passed: issues.length === 0, details: issues };
}

// Named entities require `name` and `created`; the plural labels the result.
function checkRequiredEntityFields(files: NamedFile[], plural: string): CheckResult {
  const issues: string[] = [];
  for (const f of files) {
    for (const field of missingFields(f.issues, ['name', 'created'])) {
      issues.push(`${f.name}: missing '${field}'`);
    }
  }
  return { name: `${plural} have required fields (name, created)`, passed: issues.length === 0, details: issues };
}

// One rule governs every index, because every entity carries a minute-precision
// `created` timestamp: list entities newest-first by `created`. The only per-type
// difference is how an index id maps to that timestamp — a note's id IS its
// created timestamp, while a named entity ID (`YYYY-MM-DD-<slug>`) only reveals
// the day, so its created is resolved from the entity file — and that difference
// is captured entirely by the `createdById` map the caller passes in. We then
// require the listed order to be non-increasing, matching what query results use.
// Ids with no resolvable timestamp are skipped (the index/file match checks
// report those); entities sharing a minute tie, so either order is accepted.
function checkIndexCreatedOrder(
  indexFiles: InstanceFile<{ id: string }[]>[],
  createdById: ReadonlyMap<string, string | undefined>,
  entityType: string,
): CheckResult {
  const fmt = (id: string, ts: string) => (id === ts ? `'${id}'` : `'${id}' (created ${ts})`);
  const issues: string[] = [];
  for (const idx of indexFiles) {
    const ids = idx.value.map((i) => i.id);
    for (let i = 0; i < ids.length - 1; i++) {
      const a = createdById.get(ids[i]);
      const b = createdById.get(ids[i + 1]);
      if (a && b && a < b) {
        issues.push(`${idx.relPath}: ${fmt(ids[i], a)} before ${fmt(ids[i + 1], b)}`);
        break;
      }
    }
  }
  return { name: `${entityType} index in reverse chronological order`, passed: issues.length === 0, details: issues };
}

// Surfaces everything the shared parser flagged while reading each file, so the
// validator reports exactly what the live MCP Store (Store.getIssues) does —
// the two never diverge on what is malformed, and both tag issues with the
// file's path relative to the data dir. The dedicated required-field checks
// above additionally give missing name/created/week a friendlier per-entity
// framing; the overlap is intentional.
function checkParseIssues(data: InstanceData): CheckResult[] {
  // Reader-level failures (a file that vanished mid-walk, a permissions error)
  // come pre-tagged with their path and surface as structural errors alongside
  // the parse issues.
  const all: ParseIssue[] = [...data.errors];
  const collect = (files: InstanceFile<unknown>[]) => {
    for (const f of files) {
      for (const i of f.issues) all.push({ ...i, file: f.relPath });
    }
  };
  collect(data.weeks);
  collect(data.projects);
  collect(data.actions);
  collect(data.artifacts);
  collect(data.noteIndexes);
  collect(data.projectIndexes);
  collect(data.actionIndexes);
  collect(data.artifactIndexes);

  const format = (i: ParseIssue) => `${i.file}: ${i.message}`;
  const errors = all.filter((i) => i.severity === 'error').map(format);
  const warnings = all.filter((i) => i.severity === 'warning').map(format);
  return [
    { name: 'Files load without structural errors', passed: errors.length === 0, details: errors },
    { name: 'Front matter parses without recovery', passed: warnings.length === 0, details: warnings },
  ];
}

// An aside instance is identified by an `aside.md` manifest. Validation defers
// to isAsideDir for "is this an instance?" — the single definition shared with
// discovery, resolution, and selectInstance — then additionally reports any parse
// issues, so identity and data-health never disagree.
function checkManifest(dataDir: string): { check: CheckResult; isInstance: boolean; automations?: AutomationDeclarations } {
  const name = 'Instance has an aside.md manifest';
  const result = readManifestResult(dataDir);
  const readErrors = result.issues.filter(issue => issue.code === 'read_error');
  if (readErrors.length) return { isInstance: false, check: { name, passed: false, details: readErrors.map(issue => issue.message) } };
  if (!isAsideDir(dataDir)) {
    const detail = existsSync(join(dataDir, MANIFEST_FILE)) ? `${MANIFEST_FILE} has no front matter` : `${MANIFEST_FILE} not found`;
    return { isInstance: false, check: { name, passed: false, details: [detail] } };
  }
  const issues = result.issues;
  return { isInstance: true, automations: result.value.automations, check: { name, passed: issues.length === 0, details: issues.map((i) => i.message) } };
}

// --- Public API ---

export function validate(dataDir: string): ValidationResult {
  dataDir = resolve(dataDir);
  const manifest = checkManifest(dataDir);
  // Data checks require a recognizable, readable instance. Empty collections
  // from an unrelated directory must not be reported as passing validation.
  if (!manifest.isInstance) return { passed: false, dataChecksRun: false, checks: [manifest.check] };
  const data = readInstanceData(dataDir);
  const { weeks, projects, actions, artifacts } = data;

  const actionIds = new Set(actions.map((f) => f.id));
  const projectIds = new Set(projects.map((f) => f.id));

  const allEntries: Entry[] = weeks.flatMap((w) => w.value.entries);

  const noteIndexItems = data.noteIndexes.flatMap((f) => f.value);
  const projectIndexItems = data.projectIndexes.flatMap((f) => f.value);
  const actionIndexItems = data.actionIndexes.flatMap((f) => f.value);

  const referencedActions = new Set<string>();
  for (const entry of allEntries) {
    for (const a of entry.meta.actions || []) referencedActions.add(a);
  }

  // id -> created timestamp, per entity type, for the index-order check. A note's
  // id IS its created timestamp; a named entity resolves to its file's created.
  const entryCreatedById = new Map(allEntries.map((e) => [e.meta.created, e.meta.created]));
  const projectCreatedById = new Map(projects.map((f) => [f.id, f.value.frontMatter.created]));
  const actionCreatedById = new Map(actions.map((f) => [f.id, f.value.frontMatter.created]));
  const artifactCreatedById = new Map(artifacts.map((f) => [f.id, f.value.frontMatter.created]));

  const checks: CheckResult[] = [
    manifest.check,
    checkRequiredEntityFields(actions, 'Actions'),
    checkScheduling(actions),
    checkActionLocations(actions),
    checkRecurrence(actions),
    checkRequiredEntityFields(projects, 'Projects'),
    checkRequiredEntityFields(artifacts, 'Artifacts'),
    checkCreatedFormat(weeks),
    checkWeeklyFilenames(weeks),
    checkWeeklyFrontMatter(weeks),
    checkEntityFilenames(actions, 'Action'),
    checkEntityFilenames(projects, 'Project'),
    checkCreatedMatch(actions, 'Action'),
    checkCreatedMatch(projects, 'Project'),
    checkCreatedMatch(artifacts, 'Artifact'),
    checkArtifactIdentity(artifacts),
    checkArtifactDuplicates(artifacts, data.artifactIndexes),
    checkArtifactAttachments(dataDir, artifacts),
    checkArtifactReferences(dataDir, data),
    checkReverseChronological(weeks),
    checkReferencedExist(allEntries, actionIds, 'actions'),
    checkReferencedExist(allEntries, projectIds, 'projects'),
    checkActionsReferenced(actions, referencedActions),
    checkNoteIndexCount(noteIndexItems, allEntries),
    checkNoteIndexIds(noteIndexItems, allEntries),
    checkEntityIndexMatch(projectIndexItems, projectIds, 'Project'),
    checkEntityIndexMatch(actionIndexItems, actionIds, 'Action'),
    checkArtifactIndexMatch(artifacts, data.artifactIndexes),
    checkIndexCreatedOrder(data.noteIndexes, entryCreatedById, 'Notes'),
    checkIndexCreatedOrder(data.projectIndexes, projectCreatedById, 'Project'),
    checkIndexCreatedOrder(data.actionIndexes, actionCreatedById, 'Action'),
    checkIndexCreatedOrder(data.artifactIndexes, artifactCreatedById, 'Artifact'),
    checkNoDuplicateEntryIds(allEntries),
    checkEntriesInCorrectWeek(weeks),
    checkWeeklyFrontMatterConsistency(weeks),
    checkInlineMentions(dataDir, data),
    checkResultProjects(manifest.automations, projects, projectIds),
    checkRelatedProjects(projects, projectIds),
    checkNoSelfReferences(projects),
    ...checkParseIssues(data),
  ];

  return {
    passed: checks.every((c) => c.passed),
    dataChecksRun: true,
    checks,
  };
}
