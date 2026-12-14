import { assertAutomationDeclarations } from '../../automation/declaration.js';
import type { AutomationDeclarations } from '../../core/automation.js';
import { assertDelegation, type DelegationDefinition } from '../../core/delegation.js';
import { applyRecurrenceMutation, type RecurrenceMutation } from '../../core/recurrence.js';
import { dirname, join } from 'node:path';
import { Store } from '../../source/store.js';
import { assertScheduling, isWallMinute } from '../../core/scheduling.js';
import { assertCalendarName } from '../../core/calendar-name.js';
import { assertLocationHandle } from '../../core/location-reference.js';
import {formatScalar} from '../../core/text.js';
import { validateEntryContent, serializeEntryMetadata } from './entry-file.js';
import { requireRelatedProjects, resolveEntityRefs, type NewProject, type NewAction } from './capture.js';
import { resolveMarkdownSource } from './content-source.js';
import { parseEntryBlock, splitFrontMatter, ENTRY_FENCE, ENTRY_PREAMBLE } from '../../core/parser.js';
import type { ActionFrontMatter, ProjectFrontMatter, RelatedProject } from '../../core/types.js';
import { assertAutomationEdits, hasAutomationEdits, type AutomationEdits } from '../../core/automation-edits.js';
import { trackMutation } from '../../source/mutation-result.js';
import { parseMetadata } from '../../core/metadata.js';
import { assertLinkEdits, assertRelatedProjectEdits, hasLinkEdits, hasRelatedProjectEdits, linkId, mergeLinkIds, type LinkEdits, type RelatedProjectEdits } from '../../core/link-edits.js';

function assertUpdatePaths(store: Store, file: string, description?: string): void {
  store.assertMutationPaths([file], false);
  if (description !== undefined) store.assertMutationPaths([join(dirname(file), 'index.yaml')]);
}

// Persist a description change and return a warning when it landed nowhere: an
// entity with no index row (hand-created, never indexed) silently keeps its old
// description otherwise, while the mutation reports success.
function descriptionWarning(store: Store, kind: 'notes' | 'projects' | 'actions', id: string, description?: string): string | undefined {
  if (description === undefined || store.setIndexEntry(kind, id, description)) return undefined;
  return `Description not saved: the index entry for ${formatScalar(id)} could not be updated. Run aside instance validate.`;
}

// A field-patch over an existing action or project. The convention mirrors a
// JSON merge patch on the front matter:
//   - field omitted  → leave unchanged
//   - field = value  → set / replace
//   - field = null   → remove the field (returns the entity to the prior state,
//                      e.g. deschedule, reopen)
// Renaming changes only the display name. IDs, filenames, and created timestamps
// remain fixed. Entry content is amended through `updateEntry`, not here.
export interface UpdateActionArgs {
  delegation?: DelegationDefinition | null;
  id: string;
  recurrence?: RecurrenceMutation;
  name?: string;
  scheduled?: string | null;
  deadline?: string | null;
  resolution?: 'done' | 'cancelled' | null;
  calendar?: string | null;
  calendar_account?: string | null;
  duration?: string | null;
  timezone?: string | null;
  location?: string | null;
  body?: string;
  body_file?: string;
  description?: string;
}

export interface UpdateProjectArgs {
  automations?: AutomationDeclarations | null;
  automationEdits?: AutomationEdits | null;
  id: string;
  name?: string;
  ended?: string | null;
  related_projects?: RelatedProject[] | null;
  relatedProjectEdits?: RelatedProjectEdits | null;
  body?: string;
  body_file?: string;
  description?: string;
}

// An entry's content and links are amended in place (its weekly file block). The
// id (the created timestamp) never changes. `projects`/`actions` replace the whole
// link set — value sets it, `null` or `[]` clears it, omitted leaves it. Each list
// item is an existing ID or a new-entity object, created exactly as in `capture`;
// only entry creation stays in `capture`.
// projectEdits/actionEdits add or remove only selected IDs, preserving other tags.
export interface UpdateEntryArgs {
  id: string;
  content?: string;
  content_file?: string;
  description?: string;
  projects?: (string | NewProject)[] | null;
  actions?: (string | NewAction)[] | null;
  projectEdits?: LinkEdits<NewProject> | null;
  actionEdits?: LinkEdits<NewAction> | null;
}

// The updateEntry outcome mirrors CaptureResult: the ids it created, plus any
// warning about the description.
export interface UpdateEntryResult {
  warning?: string;
  createdProjectIds: string[];
  createdActionIds: string[];
}

// The action fields the merge patch can touch — also what `fileChanged` derives
// from, so the patch and the rewrite trigger cannot drift.
export const ACTION_PATCH_FIELDS = ['name', 'scheduled', 'deadline', 'resolution', 'calendar', 'calendar_account', 'duration', 'timezone', 'location', 'delegation'] as const;

// Apply one provided merge-patch field: null (or an empty string) removes it, a
// value sets it. Callers skip undefined fields (leave unchanged).
function patchField<T extends object>(fm: T, key: keyof T, value: unknown): void {
  if (value === null || value === '') delete (fm as Record<string, unknown>)[key as string];
  else (fm as Record<string, unknown>)[key as string] = value;
}

function assertName(name: string | undefined): void {
  if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw new Error('name must be a nonblank string.');
}

export function handleUpdateAction(store: Store, args: UpdateActionArgs, now = new Date()): string | undefined {
  return trackMutation(store, () => updateAction(store, args, now)).value;
}
function updateAction(store: Store, args: UpdateActionArgs, now: Date): string | undefined {
  if (args.delegation !== undefined && args.delegation !== null) assertDelegation(args.delegation);
  assertName(args.name);
  assertCalendarName(args.calendar);
  if (args.location !== undefined && args.location !== null) assertLocationHandle(args.location);
  const action = store.getAction(args.id);
  if (!action) {
    throw new Error(`Cannot update action "${args.id}" — not found.\nHint: query actions to verify the ID; create new actions with capture or updateEntry through mutate.`);
  }

  // Null clears; every supplied string must satisfy the capture contract.
  for (const key of ['scheduled', 'deadline', 'timezone', 'duration'] as const) {
    if (args[key] !== undefined && args[key] !== null) assertScheduling({ [key]: args[key] });
  }

  const fm: ActionFrontMatter = { ...action.frontMatter };
  const file = store.getActionFile(args.id);
  if (!file) throw new Error(`Cannot update action "${args.id}" — file not found.`);
  assertUpdatePaths(store, file, args.description);
  if (args.recurrence !== undefined) {
    const issue = store.getRecordSourceHealth('action', args.id).issue
      ?? store.getRecordIssues('action', args.id).find(issue => issue.severity === 'error' &&
        (/recurrence|occurrence/.test(issue.code) || /^(recurrence|occurrence)(?:\W|$)/.test(issue.field ?? '')));
    if (issue) throw new Error(`${issue.message} Repair the recurrence declaration before mutating its schedules.`);
    fm.recurrence = applyRecurrenceMutation(action.frontMatter.recurrence, args.recurrence, now, store.getOccurrenceOriginals(args.id));
  }
  for (const key of ACTION_PATCH_FIELDS) {
    if (args[key] !== undefined) patchField(fm, key, args[key]);
  }

  assertScheduling(fm);
  const replacementBody = resolveMarkdownSource(args.body, args.body_file, 'body');
  // The .md file holds the front matter and body; the description lives only in
  // the index. Rewrite the file only when a file-backed field changed — never for
  // a description-only update.
  const fileChanged = args.recurrence !== undefined || replacementBody !== undefined || ACTION_PATCH_FIELDS.some((key) => args[key] !== undefined);
  if (fileChanged) store.saveAction(args.id, fm, replacementBody, file,
    [...ACTION_PATCH_FIELDS.filter(key => args[key] !== undefined), ...(args.recurrence !== undefined ? ['recurrence'] : [])]);
  return descriptionWarning(store, 'actions', args.id, args.description);
}

export function handleUpdateProject(store: Store, args: UpdateProjectArgs): string | undefined {
  return trackMutation(store, () => updateProject(store, args)).value;
}
function updateProject(store: Store, args: UpdateProjectArgs): string | undefined {
  assertName(args.name);
  if (args.related_projects !== undefined && args.relatedProjectEdits != null) throw new Error('Provide either related_projects or relatedProjectEdits, not both.');
  if (args.relatedProjectEdits) assertRelatedProjectEdits(args.relatedProjectEdits);
  if (args.automations !== undefined && args.automationEdits != null) throw new Error('Provide either automations or automationEdits, not both.');
  const projectExists = (id: string) => !!store.getProject(id);
  const automationEdits = args.automationEdits == null ? undefined : assertAutomationEdits(args.automationEdits, projectExists);
  if (args.ended != null && !isWallMinute(args.ended)) {
    throw new Error('ended must be a real floating time YYYY-MM-DDTHH:mm (00:00–23:59); use null to reopen the project. No records were changed.');
  }
  const project = store.getProject(args.id);
  if (!project) {
    throw new Error(`Cannot update project "${args.id}" — not found.\nHint: query projects to verify the ID; create new projects with capture or updateEntry through mutate.`);
  }

  const automations = args.automations == null ? args.automations : assertAutomationDeclarations(args.automations, projectExists);
  const fm: ProjectFrontMatter = { ...project.frontMatter };
  if (automations !== undefined) {
    if (automations === null || !Object.keys(automations).length) delete fm.automations;
    else fm.automations = automations;
  }
  if (args.name !== undefined) fm.name = args.name;
  if (args.ended !== undefined) patchField(fm, 'ended', args.ended);
  if (args.related_projects !== undefined) {
    if (args.related_projects === null || args.related_projects.length === 0) {
      delete fm.related_projects;
    } else {
      requireRelatedProjects(store, args.related_projects);
      fm.related_projects = args.related_projects;
    }
  }
  requireRelatedProjects(store, args.relatedProjectEdits?.upsert ?? []);

  const replacementBody = resolveMarkdownSource(args.body, args.body_file, 'body');
  const file = store.getProjectFile(args.id);
  if (!file) throw new Error(`Cannot update project "${args.id}" — file not found.`);
  assertUpdatePaths(store, file, args.description);
  // The .md file holds the front matter and body; the description lives only in
  // the index. Rewrite the file only when a file-backed field changed — never for
  // a description-only update.
  const fileChanged = args.automations !== undefined || hasAutomationEdits(automationEdits) || args.name !== undefined || args.ended !== undefined || args.related_projects !== undefined || hasRelatedProjectEdits(args.relatedProjectEdits) || replacementBody !== undefined;
  // Undefined keeps the exact existing Markdown tail, including indentation and
  // trailing blank lines that the read parser normalizes in its domain snapshot.
  if (fileChanged) store.saveProject(args.id, fm, replacementBody, file,
    ['name', 'automations', 'ended', 'related_projects'].filter(key => args[key as keyof UpdateProjectArgs] !== undefined), automationEdits, args.relatedProjectEdits ?? undefined);
  return descriptionWarning(store, 'projects', args.id, args.description);
}

export function handleUpdateEntry(store: Store, args: UpdateEntryArgs, now?: Date): UpdateEntryResult {
  return trackMutation(store, () => updateEntry(store, args, now)).value;
}

// Locate the selected entry within its weekly body. Splice the edited region
// so the weekly header, other entries, and their separators stay intact.
function entryRange(body: string, id: string) {
  const separators = [...body.matchAll(new RegExp(ENTRY_PREAMBLE.source, 'gm'))];
  const ranges = [0, ...separators.map(match => match.index + match[0].length)];
  for (let index = 0; index < ranges.length; index++) {
    const end = separators[index]?.index ?? body.length;
    const segment = body.slice(ranges[index], end);
    const fence = segment.match(ENTRY_FENCE);
    if (!fence || parseEntryBlock(fence[1]).value.created !== id) continue;
    const openingEnd = segment.indexOf('\n', segment.indexOf('```entry')) + 1;
    const metadataStart = ranges[index] + openingEnd;
    const metadataEnd = metadataStart + fence[1].length;
    const bodyStart = ranges[index] + fence[0].length;
    const newline = segment.slice(0, openingEnd).endsWith('\r\n') ? '\r\n' : '\n';
    return {metadataStart, metadataEnd, bodyStart, end, newline, hasNext: index < separators.length};
  }
}

function updateEntry(store: Store, args: UpdateEntryArgs, now?: Date): UpdateEntryResult {
  const currentTime = now ?? new Date();
  for (const [field, patch] of [['projects', 'projectEdits'], ['actions', 'actionEdits']] as const) {
    if (args[field] !== undefined && args[patch] != null) throw new Error(`Provide either ${field} or ${patch}, not both.`);
    if (args[patch]) assertLinkEdits(args[patch] as LinkEdits<NewProject | NewAction>, patch, currentTime);
  }
  const entry = store.getEntries().find(e => e.meta.created === args.id);
  if (!entry) {
    throw new Error(`Cannot update entry "${args.id}" — not found.\nHint: query entries to verify the ID, or use capture through mutate to create a new entry.`);
  }
  const file = store.getEntryFile(args.id);
  if (!file) throw new Error(`Cannot update entry "${args.id}" — weekly file not found.`);
  assertUpdatePaths(store, file, args.description);

  const replacementContent = resolveMarkdownSource(args.content, args.content_file, 'content');
  if (replacementContent !== undefined) validateEntryContent(replacementContent);

  // The weekly file holds the content and links; the description lives only in
  // the index. Rewrite the file only when a file-backed field changed — never for
  // a description-only update (which would also re-canonicalize the neighbours).
  const projectsChanged = args.projects !== undefined || hasLinkEdits(args.projectEdits);
  const actionsChanged = args.actions !== undefined || hasLinkEdits(args.actionEdits);
  const projectRefs = args.projects ?? args.projectEdits?.add ?? [];
  const actionRefs = args.actions ?? args.actionEdits?.add ?? [];
  const changedTags = [...(projectsChanged ? ['projects'] : []), ...(actionsChanged ? ['actions'] : [])];
  const fileChanged = replacementContent !== undefined || projectsChanged || actionsChanged;

  // Parse the weekly file and locate the entry's segment before creating any new
  // entities, so a deterministic failure here can't leave orphans behind.
  let originalWeeklyContent: string | undefined;
  let range: ReturnType<typeof entryRange>;
  let weeklyBodyOffset = 0;
  let originalMetadata: string | undefined;
  let currentProjectIds = entry.meta.projects ?? [];
  let currentActionIds = entry.meta.actions ?? [];
  if (fileChanged) {
    store.prepareSourceMutation(file, original => {
      if (original === undefined) throw new Error(`Cannot update entry "${args.id}" — weekly file is missing.`);
      originalWeeklyContent = original;
      const split = splitFrontMatter(original);
      if (!split.present) throw new Error(`Cannot update entry "${args.id}" — could not parse weekly file.`);
      weeklyBodyOffset = original.length - split.body.length;
      range = entryRange(split.body, args.id);
      if (!range) throw new Error(`Cannot update entry "${args.id}" — not found in weekly file.`);
      originalMetadata = split.body.slice(range.metadataStart, range.metadataEnd);
      // Patch the current disk tags, including external edits not yet observed by
      // the watcher. Tolerant reads may drop malformed IDs; refuse to erase them
      // implicitly when a patch needs to preserve that list.
      const diskMetadata = parseEntryBlock(originalMetadata).value;
      const rawMetadata = parseMetadata(originalMetadata, `entry ${args.id}`).toJS();
      for (const [field, patch] of [['projects', 'projectEdits'], ['actions', 'actionEdits']] as const) {
        const current = rawMetadata[field];
        if (hasLinkEdits(args[patch]) && current != null && (!Array.isArray(current) || current.some(id => typeof id !== 'string'))) {
          throw new Error(`Cannot patch entry ${args.id}: existing ${field} must be a list of text IDs. Repair it or replace the full list.`);
        }
      }
      currentProjectIds = diskMetadata.projects ?? [];
      currentActionIds = diskMetadata.actions ?? [];
      // New entity IDs are deterministic. Preflight the complete metadata merge
      // before resolving references creates records: even valid YAML can contain
      // custom aliases that cannot safely survive replacement of a link list.
      const predictedIds = (refs: (string | NewProject | NewAction)[]) => refs.map(ref => linkId(ref, currentTime));
      serializeEntryMetadata(args.id,
        args.projects !== undefined ? predictedIds(projectRefs) : mergeLinkIds(currentProjectIds, predictedIds(projectRefs), args.projectEdits?.remove ?? []),
        args.actions !== undefined ? predictedIds(actionRefs) : mergeLinkIds(currentActionIds, predictedIds(actionRefs), args.actionEdits?.remove ?? []),
        originalMetadata, changedTags);
    });
  }

  // Merge-patch: omit a field to keep it. Content is replaced wholesale; the link
  // lists replace the whole set, with null/[] clearing them. A provided list is
  // resolved like capture's: existing IDs are validated, new-entity objects are
  // created (this entry is their context).
  const refs = resolveEntityRefs(store, projectRefs, actionRefs, currentTime);
  const projectIds = args.projects !== undefined ? refs.projectIds : mergeLinkIds(currentProjectIds, refs.projectIds, args.projectEdits?.remove ?? []);
  const actionIds = args.actions !== undefined ? refs.actionIds : mergeLinkIds(currentActionIds, refs.actionIds, args.actionEdits?.remove ?? []);

  if (range && originalWeeklyContent !== undefined) {
    const {metadataStart, metadataEnd, bodyStart, end, newline, hasNext} = range;
    const metadata = changedTags.length
      ? serializeEntryMetadata(args.id, projectIds, actionIds, originalMetadata, changedTags).replace(/\n/g, newline)
      : originalMetadata;
    const source = originalWeeklyContent;
    const slice = (start: number, finish?: number) =>
      source.slice(weeklyBodyOffset + start, finish === undefined ? undefined : weeklyBodyOffset + finish);
    let tail = slice(metadataEnd);
    if (replacementContent !== undefined) {
      const body = replacementContent.trimEnd();
      tail = slice(metadataEnd, bodyStart) + (body ? newline + newline + body : '') +
        newline + (hasNext ? newline : '') + slice(end);
    }
    const weeklyContent = originalWeeklyContent.slice(0, weeklyBodyOffset + metadataStart) + metadata + tail;
    store.saveEntry(args.id, file, weeklyContent);
  }
  return { warning: descriptionWarning(store, 'notes', args.id, args.description), createdProjectIds: refs.createdProjectIds, createdActionIds: refs.createdActionIds };
}
