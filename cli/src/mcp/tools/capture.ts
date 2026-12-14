import { assertAutomationDeclarations } from '../../automation/declaration.js';
import { assertRecurrence, type RecurrenceSchedule } from '../../core/recurrence.js';
import type { AutomationDeclarations } from '../../core/automation.js';
import { assertDelegation, type DelegationDefinition } from '../../core/delegation.js';
import { join } from 'node:path';
import { Store } from '../../source/store.js';
import { assertScheduling } from '../../core/scheduling.js';
import { assertCalendarName } from '../../core/calendar-name.js';
import { assertLocationHandle } from '../../core/location-reference.js';
import { formatDate, formatTimestamp, getMonday, getSunday, getWeekNumber } from '../../core/date.js';
import { linkId } from '../../core/link-edits.js';
import { validateEntryContent, buildEntryBlock, renderEntries, splitEntrySegments, splitWeekFile } from './entry-file.js';
import { resolveMarkdownSource } from './content-source.js';
import type { ActionFrontMatter, ProjectFrontMatter } from '../../core/types.js';
import { trackMutation } from '../../source/mutation-result.js';
import { ENTRY_PREAMBLE } from '../../core/parser.js';
import { stringifyYaml } from '../../core/yaml.js';
import { serializeRecord } from '../../source/serialize.js';

export interface NewProject {
  automations?: AutomationDeclarations;
  name: string;
  description: string;
  body?: string;
  body_file?: string;
  related_projects?: { project: string; description: string }[];
}

export interface NewAction {
  delegation?: DelegationDefinition;
  recurrence?: RecurrenceSchedule[];
  name: string;
  description: string;
  body?: string;
  body_file?: string;
  scheduled?: string;
  timezone?: string;
  duration?: string;
  location?: string;
  calendar?: string;
  calendar_account?: string;
  deadline?: string;
}

export interface CaptureArgs {
  content?: string;
  content_file?: string;
  description: string;
  projects?: (string | NewProject)[];
  actions?: (string | NewAction)[];
}

// The capture outcome: the ids it created, so callers act on them directly.
export interface CaptureResult {
  entryId: string;
  createdProjectIds: string[];
  createdActionIds: string[];
}

// The outcome of resolving a link list that mixes existing IDs with new-entity
// objects: the full lists in supplied order plus the created subset, so
// callers can report and calendar-sync what this call brought into being.
export interface ResolvedRefs {
  projectIds: string[];
  actionIds: string[];
  createdProjectIds: string[];
  createdActionIds: string[];
}

// Split a link list into existing IDs and new-entity objects.
function partitionRefs<T>(refs: (string | T)[]): { existing: string[]; created: T[] } {
  const existing: string[] = [];
  const created: T[] = [];
  for (const r of refs) {
    if (typeof r === 'string') existing.push(r);
    else created.push(r);
  }
  return { existing, created };
}

// Creation follows the order of the drafts in each list. Put their IDs back
// in the original positions alongside existing links.
function orderedIds(refs: (string | NewProject | NewAction)[], createdIds: string[]): string[] {
  let next = 0;
  return refs.map(ref => typeof ref === 'string' ? ref : createdIds[next++]);
}

// Every existing-ID ref must resolve; a miss fails the whole call before any writes.
function requireExisting(ids: string[], exists: (id: string) => boolean, entity: 'project' | 'action'): void {
  const cap = entity === 'project' ? 'Project' : 'Action';
  for (const id of ids) {
    if (!exists(id)) {
      throw new Error(`${cap} "${id}" not found.\nHint: use {create: {name, description}} to create a new ${entity}, or query ${entity}s for the correct ID and link it with {id: "..."}.`);
    }
  }
}

// A related-project link names a saved project or one this call creates.
export function requireRelatedProjects(store: Store, links: readonly { project: string }[], created: readonly string[] = []): void {
  for (const link of links) {
    if (!store.getProject(link.project) && !created.includes(link.project)) {
      throw new Error(`Related project "${link.project}" not found.\nHint: query projects to find the correct ID.`);
    }
  }
}

// Reject derived-ID collisions, both within this call and against existing
// files. Distinct names can slugify to the same ID (e.g. "Eye + face" and
// "Eye face"), and the {today}- prefix only disambiguates across days.
function rejectIdCollisions(
  store: Store,
  ids: string[],
  named: { name: string }[],
  entityDir: string,
  entity: 'project' | 'action',
): void {
  const cap = entity === 'project' ? 'Project' : 'Action';
  if (ids.length) store.assertMutationPaths([join(entityDir, 'index.yaml')]);
  const seen = new Set<string>();
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (seen.has(id)) {
      throw new Error(`Two new ${entity}s derive the same ID "${id}" (from name "${named[i].name}"). Choose a different name.`);
    }
    seen.add(id);
    store.assertNewRecordPath(join(entityDir, `${id}.md`), `${cap} ID "${id}" already exists. Choose a different name.`);
  }
}

// Resolve `projects`/`actions` link lists: validate the existing IDs, then create
// the new entities. Name collisions are rejected up front, before any writes
// (step 3). Shared by capture and updateEntry — the two operations whose link
// lists create projects and actions.
export function resolveEntityRefs(
  store: Store,
  projects: (string | NewProject)[],
  actions: (string | NewAction)[],
  currentTime: Date,
): ResolvedRefs {
  return trackMutation(store, () => resolveRefs(store, projects, actions, currentTime)).value;
}
function resolveRefs(store: Store, projects: (string | NewProject)[], actions: (string | NewAction)[], currentTime: Date): ResolvedRefs {
  const dataDir = store.getDataDir();
  const year = String(currentTime.getFullYear());
  const projectsDir = join(dataDir, 'projects', year);
  const actionsDir = join(dataDir, 'actions', year);

  // 1. Separate existing refs from new entities
  const { existing: existingProjectIds, created: newProjects } = partitionRefs(projects);
  const { existing: existingActionIds, created: newActions } = partitionRefs(actions);

  const recurrences = newActions.map(action => {
    if (action.delegation !== undefined) assertDelegation(action.delegation);
    assertScheduling(action);
    assertCalendarName(action.calendar);
    if (action.location !== undefined) assertLocationHandle(action.location);
    if (action.recurrence === undefined) return undefined;
    if (action.scheduled) throw new Error('A recurrence template cannot also have scheduled set.');
    return assertRecurrence(action.recurrence);
  });

  // 2. Validate existing refs
  requireExisting(existingProjectIds, (id) => !!store.getProject(id), 'project');
  requireExisting(existingActionIds, (id) => !!store.getAction(id), 'action');

  // 3. Derive IDs for every new entity and reject collisions up front, before any
  // writes — so a call either creates everything or nothing. Doing this here (not
  // mid-loop) means the deterministic failure — a name collision — can no longer
  // fire after some projects/actions are already on disk. (An I/O failure
  // mid-sequence can still leave a partial create; only the collision check is
  // all-or-nothing.)
  const newProjectIds = newProjects.map(np => linkId(np, currentTime));
  const newActionIds = newActions.map(na => linkId(na, currentTime));
  rejectIdCollisions(store, newProjectIds, newProjects, projectsDir, 'project');
  rejectIdCollisions(store, newActionIds, newActions, actionsDir, 'action');

  // Validate related_projects references (existing projects or ones created here).
  for (const proj of newProjects) requireRelatedProjects(store, proj.related_projects ?? [], newProjectIds);
  const projectExists = (id: string) => newProjectIds.includes(id) || !!store.getProject(id);
  const automations = newProjects.map(project => project.automations === undefined ? undefined : assertAutomationDeclarations(project.automations, projectExists));

  // Resolve every draft before creating anything: a later unreadable source or
  // conflicting input must not leave earlier projects/actions behind.
  const projectBodies = newProjects.map(proj => resolveMarkdownSource(proj.body, proj.body_file, 'body') ?? '');
  const actionBodies = newActions.map(act => resolveMarkdownSource(act.body, act.body_file, 'body') ?? '');

  // 4. Create new projects (IDs derived and collision-checked in step 3).
  for (let i = 0; i < newProjects.length; i++) {
    const proj = newProjects[i];
    const id = newProjectIds[i];
    const file = join(projectsDir, `${id}.md`);

    const fm: ProjectFrontMatter = { name: proj.name, created: formatTimestamp(currentTime) };
    if (automations[i] !== undefined) fm.automations = automations[i];
    if (proj.related_projects && proj.related_projects.length > 0) fm.related_projects = proj.related_projects;
    store.saveProject(id, fm, projectBodies[i], file);
    store.addIndexEntry('projects', file, id, proj.description);
  }

  // 5. Create new actions (IDs derived and collision-checked in step 3).
  for (let i = 0; i < newActions.length; i++) {
    const act = newActions[i];
    const id = newActionIds[i];
    const file = join(actionsDir, `${id}.md`);

    const fm: ActionFrontMatter = { name: act.name, created: formatTimestamp(currentTime) };
    if (act.delegation !== undefined) fm.delegation = assertDelegation(act.delegation);
    if (recurrences[i] !== undefined) fm.recurrence = recurrences[i];
    if (act.scheduled) fm.scheduled = act.scheduled;
    if (act.timezone) fm.timezone = act.timezone;
    if (act.duration) fm.duration = act.duration;
    if (act.location !== undefined) fm.location = act.location;
    if (act.calendar) fm.calendar = act.calendar;
    if (act.calendar_account) fm.calendar_account = act.calendar_account;
    if (act.deadline) fm.deadline = act.deadline;
    store.saveAction(id, fm, actionBodies[i], file);
    store.addIndexEntry('actions', file, id, act.description);
  }

  return {
    projectIds: orderedIds(projects, newProjectIds),
    actionIds: orderedIds(actions, newActionIds),
    createdProjectIds: newProjectIds,
    createdActionIds: newActionIds,
  };
}

// Create a new entry, optionally creating new projects and actions in the same
// call. The entry is always new — editing an existing entry is updateEntry.
export function handleCapture(store: Store, args: CaptureArgs, now = new Date(), entryTime?: Date): CaptureResult {
  return trackMutation(store, () => capture(store, args, now, entryTime)).value;
}

/** Select the timestamp used by both the entry body references and its weekly file. */
export function nextCaptureTime(store: Store, now: Date): Date {
  const existingTimestamps = new Set(store.getEntries().map(entry => entry.meta.created));
  const time = new Date(now);
  while (existingTimestamps.has(formatTimestamp(time))) time.setMinutes(time.getMinutes() + 1);
  return time;
}

function capture(store: Store, args: CaptureArgs, currentTime: Date, plannedEntryTime?: Date): CaptureResult {
  const dataDir = store.getDataDir();

  const content = resolveMarkdownSource(args.content, args.content_file, 'content');
  if (content === undefined) throw new Error('Provide either content or content_file.');
  validateEntryContent(content);

  const entryTime = plannedEntryTime ?? nextCaptureTime(store, currentTime);
  const entryId = formatTimestamp(entryTime);

  // Derive the weekly file from entryTime, not currentTime: the collision bump
  // above can carry the entry past midnight into the next week (or year).
  const monday = getMonday(entryTime);
  const mondayStr = formatDate(monday);
  const weekFilePath = join(dataDir, 'notes', String(monday.getFullYear()), `${mondayStr}.md`);
  // Reject unsafe note destinations before creating any linked entities.
  store.assertMutationPaths([weekFilePath, join(dataDir, 'notes', String(monday.getFullYear()), 'index.yaml')]);

  const refs = resolveEntityRefs(store, args.projects ?? [], args.actions ?? [], currentTime);
  const { projectIds: allProjectIds, actionIds: allActionIds, createdProjectIds, createdActionIds } = refs;

  const entryBlock = (newline?: string) => buildEntryBlock(entryId, allProjectIds, allActionIds, content, newline);

  store.saveEntry(entryId, weekFilePath, fileContent => {
    let weeklyContent: string;
    if (fileContent !== undefined) {
      const split = splitWeekFile(fileContent);
      if (split) {
        const preambles = [...split.body.matchAll(new RegExp(ENTRY_PREAMBLE.source, 'gm'))];
        const first = preambles[0];
        // Splice into an existing weekly file without reprinting other entries.
        // Keep the legacy repair for missing or padded entry preambles.
        if (first && preambles.every(match => /^---\r?\n$/.test(match[0])) &&
            !split.body.slice(0, first.index).trimStart().startsWith('```entry')) {
          const eol = first[0].endsWith('\r\n') ? '\r\n' : '\n';
          const entry = renderEntries([entryBlock(eol)], eol);
          return split.frontMatter + split.body.slice(0, first.index) + entry + eol + eol + split.body.slice(first.index);
        }
        const header = split.frontMatter.endsWith('\n') ? split.frontMatter : split.frontMatter + '\n';
        weeklyContent = header + '\n' + renderEntries([entryBlock(), ...splitEntrySegments(split.body)]) + '\n';
      } else {
        // No recognizable front matter — keep any existing entries as the body.
        weeklyContent = renderEntries([entryBlock(), ...splitEntrySegments(fileContent)]) + '\n';
      }
    } else {
      const metadata = stringifyYaml({week: getWeekNumber(entryTime), week_start: mondayStr, week_end: formatDate(getSunday(entryTime))});
      weeklyContent = serializeRecord(metadata, renderEntries([entryBlock()]));
    }

    return weeklyContent;
  });
  store.addIndexEntry('notes', weekFilePath, entryId, args.description);

  return { entryId, createdProjectIds, createdActionIds };
}
