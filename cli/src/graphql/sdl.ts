
// The executable schema is the reference for field shapes and value contracts.
// Workflow guidance belongs in MCP resources, not another field catalog.
import { schemaWithAliases } from './field-names.js';
import { systemInfoSDL } from './system-info-sdl.js';
const pageArgs = (type: string) => `
  "Maximum records on this page, from 1 to 100."
  limit: Int = 20
  "Nonnegative number of matching records to skip."
  offset: Int = 0
  "${type === 'Action' ? 'Action ordering before pagination. Scheduled and deadline orders put missing values last in either direction; see ActionOrder for clock and tie semantics.' : 'Creation order with ID as a deterministic tie-breaker.'}"
  orderBy: ${type === 'Action' ? 'ActionOrder' : 'RecordOrder'} = CREATED_DESC
`;
const relation = (type: string) => `
  "Filter the full collection before pagination.${type === 'Action' ? ' Projection bounds follow Query.actions.' : ''}"
  where: ${type}Where
  ${pageArgs(type)}
`;
const entryRelation = (type: string) => `
  "Require this relationship. Omit for either kind. Each matching pair appears once with all its relationships."
  relationship: EntryRelationshipKind
  ${relation(type)}
`;
const dates = (field: string) => `
  "Inclusive lower bound on the authored ${field} date; records without it do not match."
  ${field}From: Date
  "Inclusive upper bound on the authored ${field} date; records without it do not match."
  ${field}To: Date
`;
const commonWhere = (type: string) => `
  "Exact record IDs without handle prefixes.${type === 'Action' ? ' May identify projected occurrences.' : ''} Omit for any ID; [] matches nothing."
  ids: [ID!]
  ${dates('created')}
  "Case-insensitive ECMAScript regex without delimiters or flags. Matches ${type === 'Entry' ? 'content and index description' : 'name, index description, and Markdown body'}${type === 'Artifact' ? ', not attachment contents' : ''}."
  regex: String
  "Legacy alias for regex: case-insensitive ECMAScript regex without delimiters or flags. Matches ${type === 'Entry' ? 'content and index description' : 'name, index description, and Markdown body'}${type === 'Artifact' ? ', not attachment contents' : ''}. Do not combine with regex in the same filter."
  search: String @deprecated(reason: "Use regex for explicit pattern matching, or Query.search with rankBy.semantic for natural-language ranking.")
`;
const booleanWhere = (type: string) => `
  "Require every predicate; [] is true. Sibling fields are also ANDed."
  and: [${type}Where!]
  "Require at least one predicate; [] is false."
  or: [${type}Where!]
  "Negate one predicate."
  not: ${type}Where
`;
const associationIds = (field: string, what: string) => `
  "Match any of these ${what} IDs; omit for no restriction, [] for no ${what} association."
  ${field}Ids: [ID!]
`;
const refInput = `
  "Optional label for linking to this record within the same mutation field."
  ref: String
`;
const bodyInput = (updating = false) => `
  "${updating ? 'Replace' : 'Initial'} Markdown body. Exclusive with bodyFile; omit both to ${updating ? 'preserve it' : 'use an empty body'}. Empty text clears it; null is not accepted."
  body: String
  "Absolute path to a readable regular UTF-8 file on this server. Its entire text supplies the body, without parsing metadata. Exclusive with body."
  bodyFile: String
`;
const entryBodyInput = (updating = false) => `
  "${updating ? 'Replace the entry Markdown. Omit both body fields to preserve it' : 'Entry Markdown in the user\'s voice. Provide exactly one of body or bodyFile'}. Empty text is allowed. Null is rejected."
  body: String
  "Absolute path to a readable regular UTF-8 file on this server. Its entire text supplies the entry without parsing metadata. Exclusive with body."
  bodyFile: String
`;
const descriptionInput = (required = false) => `
  "One-line index summary in the user's voice. ${required ? 'Required for discovery and scanning.' : 'Omit to preserve; null is not accepted.'}"
  description: String${required ? '!' : ''}
`;
const nameInput = (required = false) => `
  "${required ? 'Display name used to derive the fixed record ID.' : 'Display name; changing it preserves the ID and references. Omit to preserve; null is not accepted.'}"
  name: String${required ? '!' : ''}
`;
const scheduling = (mode: 'stored' | 'create' | 'update') => {
  const clear = (text: string) => mode === 'update' ? ` ${text}` : '';
  const provided = (text: string) => mode === 'create' ? ` ${text}` : '';
  return `
    "When to do the work: YYYY-MM-DD for all-day, or YYYY-MM-DDTHH:mm wall time qualified by timezone when present.${provided('Only set when the user supplied a date; omission keeps ordinary actions in backlog.')}${clear('Null deschedules an ordinary action.')}"
    scheduled: String
    "Hard deadline: YYYY-MM-DD or YYYY-MM-DDTHH:mm local wall time.${provided('Only set when the user stated a deadline.')}${clear('Null removes it.')}"
    deadline: String
    "Readable calendar name; must resolve uniquely alone or with calendarAccount. Event sync requires a calendar and either scheduled time or a template recurrence schedule.${clear('Null stops sync and removes the owned event.')}"
    calendar: String
    "Readable account name qualifying an ambiguous calendar name.${clear('Null clears the qualifier.')}"
    calendarAccount: String
    "Positive fixed ISO duration in whole minutes, such as PT1H; P1D means 24 elapsed hours. ${mode === 'update' ? 'Omit to preserve the existing or inherited duration. Null removes the stored value, restoring the PT30M default for timed Calendar events.' : 'Absent duration defaults to PT30M for timed Calendar events.'} All-day events span dates.${provided('Only set when the user supplied a duration.')}"
    duration: String
    "IANA zone qualifying a timed scheduled value, such as America/Los_Angeles; absent means floating time. All-day dates ignore it.${provided('Only set when the user specified a zone.')}${clear('Null restores floating time.')}"
    timezone: String
    "Complete bare aside:/location/? URL with geo, postal, or both; Markdown labels are not accepted. ${mode === 'update' ? 'Omit to preserve; null removes the value, including an inherited location when materializing an occurrence.' : mode === 'create' ? 'Omit when absent; null is not accepted. Templates supply their location to unsaved occurrences.' : 'Unsaved occurrences inherit the template location; saved occurrences retain their own value.'}"
    location: String
  `;
};
const automationsInput = (updating = false) => `
  "${updating ? 'Edit this owner’s named automations. Omit or null preserves declarations. Use set for explicit replacement; patch/upsert/remove preserve other jobs.' : 'Initial named automations for this project.'}"
  automations: ${updating ? 'AutomationEditsInput' : '[CreateAutomationInput!]'}
`;
const recordIdentity = (action = false) => `
  "Record ID without a handle prefix. Entry IDs are created timestamps; other saved IDs are date-prefixed slugs.${action ? ' Exact projected occurrence IDs also work with action and updateAction independently of list projection bounds.' : ''}"
  id: ID!
  "${action ? 'Source-relative Aside URL for Markdown. Projected occurrences use the original occurrence identity.' : 'Source-relative Aside URL for use in Markdown.'}"
  handle: String!
  "One-line index summary; null when the index has no description."
  description: String
  "Absolute server path to the saved Markdown record. Entries sharing a week return the same containing file.${action ? ' Null for an unsaved projected occurrence; use Occurrence.projected for its semantic state.' : ''}"
  filePath: String${action ? '' : '!'}
`;
const referenceFields = `
  "One explicitly named region of this record’s Markdown, or null when absent or ambiguous."
  region("Exact data-region ID within this record." id: ID!): Region
  "Valid regions declared in this record’s Markdown, in source order."
  regions: [Region!]!
  "Existing records directly referenced by the authored Markdown. Missing targets are omitted and diagnosed; external links, code, and self references are excluded."
  links("Nonnegative targets to skip." offset: Int = 0, "Maximum targets, 1 through 100." limit: Int = 20): LinkPage!
  "Existing indexed attachments directly referenced by the authored Markdown. Files never originate links; their bytes are not scanned."
  attachmentLinks("Nonnegative targets to skip." offset: Int = 0, "Maximum targets, 1 through 100." limit: Int = 20): AttachmentPage!
  "Saved records directly referencing this exact record. Projected actions are excluded as sources. Attachment references appear only on Attachment.backlinks."
  backlinks("Nonnegative sources to skip." offset: Int = 0, "Maximum sources, 1 through 100." limit: Int = 20): LinkPage!
`;
const mutationError = `
  "Null on success. Consolidated agent-readable failures or warnings, with confirmed saved effects and recovery guidance for partial writes. Also retained in extensions.mutations when omitted."
  error: String
`;
const deletionFields = `
  "Exact saved record ID, without the handle prefix."
  id: ID!
  "Canonical handle of the record being checked or deleted."
  handle: String!
  "Incoming references grouped by source, field, and exact target, including owned attachments."
  managedBacklinks("Nonnegative references to skip." offset: Int = 0, "Maximum references, 1 through 100." limit: Int = 20): ManagedBacklinkPage!
  "Available tools for editing the reported references."
  recovery: String
`;
const recurrenceFields = `
  "Authored start: YYYY-MM-DD for all-day, or YYYY-MM-DDTHH:mm wall time for timed recurrence."
  dtstart: String!
  "RRULE containing FREQ; starts must fall on whole minutes. End with inclusive UNTIL or COUNT, never both. UNTIL uses YYYYMMDD for all-day, YYYYMMDDTHHmmss for floating time, or YYYYMMDDTHHmmssZ for zoned time."
  rrule: String!
  "IANA zone for a timed start; omit for floating time. All-day starts have no zone."
  timezone: String
`;
const attachmentsInput = (field = 'attachments') => `
  "Import files as attachments, copying and preserving each source. Adds or replaces only named files; omission or [] preserves existing attachments. HTML imports grant scripts read-only access to records across the selected instance when previewed; scripts can send that data externally."
  ${field}: [ArtifactAttachmentInput!]
`;

export function graphQLDocument() {
  return schemaWithAliases(`
    "Aside records and instance operations. Query root records belong to the selected instance."
    schema { query: Query mutation: Mutation }

    "A real YYYY-MM-DD calendar date. Bounds are inclusive and compare authored date portions, without converting to instants."
    scalar Date

    "Whether model discovery confirmed a choice in the current execution context."
    enum ModelAvailability {
      "Confirmed by the current catalog."
      AVAILABLE
      "Retained from a previous successful catalog after discovery failed; inspect reason."
      UNKNOWN
    }
    "One selectable automation model, including its exact selection name."
    type ModelOption {
      "Use this exact string as execution.model in an automation."
      selector: String!
      "Human-readable catalog label."
      label: String!
      "True for a vendor-discovered built-in selection; false for an instance-defined named selection."
      builtin: Boolean!
      "Built-in runtime, when applicable."
      engine: String
      "Exact vendor model identifier, when applicable."
      vendorModelId: String
      "Confidence in the most recent discovery."
      availability: ModelAvailability!
      "Explanation of uncertain availability, when present."
      reason: String
    }
    "Behavior when an occurrence arrives while the same automation is running."
    enum AutomationOverlap {
      "Keep only the latest overlapping occurrence for one follow-up run. The default."
      LATEST
      "Drop overlapping occurrences."
      SKIP
    }
    "Exactly one schedule form: cron (optional timezone), rrule with dtstart (optional timezone), or at alone. Omit unused fields; null and incompatible fields are rejected before writes."
    input AutomationScheduleInput {
      "Five-field cron expression, minute through weekday."
      cron: String
      "RRULE containing FREQ; requires dtstart. UNTIL uses UTC YYYYMMDDTHHmmssZ and cannot combine with COUNT."
      rrule: String
      "RRULE start wall time, YYYY-MM-DDTHH:mm[:ss]."
      dtstart: String
      "IANA zone for cron or RRULE; omission uses the machine's local zone. Not used with at."
      timezone: String
      "One-time ISO timestamp with Z or an explicit offset."
      at: String
    }
    "Exactly one execution form: command with optional args, or model with instructionArtifact. Omit unused fields; null and incompatible fields are rejected before writes."
    input AutomationRunInput {
      "Executable path or PATH command, launched without a shell in the configured execution cwd."
      command: String
      "Literal arguments for command; no shell expansion."
      args: [String!]
      "Selectable model name from this instance's execution.models catalog; requires instructionArtifact. Newly supplied choices are validated in this owner's instance."
      model: String
      "Link the instruction artifact by ID or create it inline. Aside includes its URL and current primary text in the launch prompt."
      instructionArtifact: ArtifactLinkInput
    }
    "Agent execution configuration; model choices and artifact creation follow automation authoring."
    input AgentRunInput {
      "Selectable model name from this instance's execution.models catalog."
      model: String!
      "Artifact with readable primary instructions; link its exact ID or create inline."
      instructionArtifact: ArtifactLinkInput!
    }
    "Action delegation uses an agent and inherits scheduling from the action. Timeout defaults to PT30M. Commands are unsupported."
    input DelegationInput {
      "Agent and artifact supplying instructions."
      execution: AgentRunInput!
      "Positive fixed ISO duration, up to 2147483647ms; omit for PT30M. Null is not accepted."
      timeout: String
    }
    "One complete named automation declaration. Duplicate names in an authoring list are rejected. Omit optional fields for defaults; null is not accepted. The enclosing automations input defines replacement scope."
    input CreateAutomationInput {
      "Nonblank name unique within the defining instance or project."
      name: String!
      "When to execute."
      schedule: AutomationScheduleInput!
      "What to execute."
      execution: AutomationRunInput!
      "Whether to schedule runs; defaults to true."
      enabled: Boolean
      "Positive fixed ISO duration; defaults to PT30M and must not exceed 2147483647 milliseconds."
      timeout: String
      "Concurrent occurrence policy; defaults to LATEST."
      overlap: AutomationOverlap
      "Distinct project IDs to tag on one timeline entry for each failure or nonempty result. Omit or pass [] to disable."
      resultProjectIds: [ID!]
    }

    "Patch fields on an existing named job. Omitted fields preserve saved values, including unavailable models. Null removes optional fields and restores defaults. schedule and execution cannot be null; their supplied nested fields are merged, and the resulting job must have a valid schedule and execution form."
    input UpdateAutomationInput {
      "Exact existing nonblank job name; use upsert to create a new job."
      name: String!
      "Merge only supplied schedule fields; omit to preserve. Cannot be null."
      schedule: AutomationSchedulePatchInput
      "Merge only supplied execution fields; omit to preserve. Cannot be null."
      execution: AutomationRunPatchInput
      "Set scheduling eligibility; null removes the override and restores true."
      enabled: Boolean
      "Set a positive fixed ISO duration; null restores PT30M."
      timeout: String
      "Set concurrent occurrence policy; null restores LATEST."
      overlap: AutomationOverlap
      "Replace the list of project IDs for timeline results. Omit to preserve, or pass [] or null to disable."
      resultProjectIds: [ID!]
    }
    "Merge supplied fields into the existing schedule. Omission preserves; null removes a field. To switch forms, explicitly null the old form's incompatible fields and supply the new ones. The merged result must contain exactly one of cron, rrule with dtstart, or at."
    input AutomationSchedulePatchInput {
      "Five-field cron expression; null removes it when changing schedule form."
      cron: String
      "RRULE containing FREQ; null removes it when changing schedule form."
      rrule: String
      "RRULE start wall time, YYYY-MM-DDTHH:mm[:ss]; null removes it when changing schedule form."
      dtstart: String
      "IANA zone; null removes the override and restores the machine's local zone for cron/RRULE."
      timezone: String
      "One-time ISO timestamp with Z or an explicit offset; null removes it when changing schedule form."
      at: String
    }
    "Merge supplied fields into the existing execution definition. Omission preserves; null removes a field. To switch between command and model execution, explicitly null incompatible fields and provide the new required fields. Only explicitly supplied model choices must be selectable; an omitted saved model is preserved."
    input AutomationRunPatchInput {
      "Executable path or PATH command; null removes it when switching to model execution."
      command: String
      "Literal command arguments; null removes them."
      args: [String!]
      "New selectable model name; omit to preserve an unavailable saved choice; null removes it when switching to commands."
      model: String
      "Link or create the artifact supplying instructions; null removes it when switching to command execution."
      instructionArtifact: ArtifactLinkInput
    }

    "Changes to individual named automation declarations. Patches merge fields on existing jobs; upserts replace complete definitions; remove deletes jobs. Names must be nonblank and unique within each list, and occur in only one operation. Edited declarations are validated; unrelated jobs remain intact."
    input AutomationEditsInput {
      "Replace all of this owner’s declarations; [] clears. Exclusive with patch, upsert, and remove. Null is not accepted."
      set: [CreateAutomationInput!]
      "Update only supplied fields on these existing jobs. Omit, null, or [] patches nothing."
      patch: [UpdateAutomationInput!]
      "Create or replace only these jobs using their complete definitions. Omit, null, or [] leaves other jobs unchanged."
      upsert: [CreateAutomationInput!]
      "Remove only these exact job names; absent names are harmless. Omit, null, or [] removes nothing."
      remove: [String!]
    }

    "Observed process outcome, without asserting whether the user's requested task was completed."
    enum AutomationRunStatus {
      "This daemon is observing an active execution."
      RUNNING
      "Process exited successfully."
      SUCCEEDED
      "Execution failed; inspect error and logs."
      FAILED
      "Execution exceeded its configured timeout."
      TIMED_OUT
      "Execution was cancelled during shutdown."
      CANCELLED
      "An earlier daemon left this run unfinished; its outcome is unknown."
      UNOBSERVED
    }
    "Output stream retained for an automation run."
    enum AutomationLogStream {
      "Standard output."
      STDOUT
      "Standard error."
      STDERR
    }
    "Execution context for this instance. Reading never executes work."
    type Execution {
      "Expected absolute .aside execution configuration path, including when the file is absent."
      filePath: String!
      "Resolved execution working directory; null when configuration is invalid."
      cwd: String
      "Selectable model names in this execution context. Vendor discovery runs only when this field is selected."
      models("Recheck discovery instead of reusing the catalog." refresh: Boolean = false): [ModelOption!]!
    }
    "Exact named declaration filter."
    input AutomationWhere { "Exact declared name." name: String }
    "Retained execution filters, applied before pagination."
    input AutomationRunWhere {
      "Exact retained run ID."
      id: ID
      "Exact automation name."
      name: String
      "Match these observed process outcomes; omit for any, [] for none."
      status: [AutomationRunStatus!]
    }
    "Persisted schedule fields. Exactly one cron, rrule with dtstart, or at form."
    type AutomationSchedule {
      "Five-field cron expression."
      cron: String
      "Stored recurrence rule."
      rrule: String
      "Stored start wall time."
      dtstart: String
      "Stored IANA zone override."
      timezone: String
      "One-time ISO instant."
      at: String
    }
    "Persisted execution fields. Either command with optional args, or model with instructionArtifact."
    type AutomationRunDefinition {
      "Executable path or PATH command."
      command: String
      "Literal command arguments."
      args: [String!]
      "Stored model selection name; may no longer be selectable."
      model: String
      "Current instruction artifact. A missing target returns null with diagnostics. See AutomationRun.launchedPrompt for the instructions sent to a particular run."
      instructionArtifact: Artifact
    }
    "One named declaration on its enclosing instance, project, or action. An action delegation has the name delegation. Invalid saved declarations have null configuration fields and source diagnostics. Observations are null when unavailable."
    type Automation {
      "Source-relative Aside URL for the declaration or action delegation."
      handle: String!
      "Exact name, unique within this owner."
      name: String!
      "Persisted schedule; null if invalid or derived from an owning action."
      schedule: AutomationSchedule
      "Persisted execution definition; null if invalid."
      execution: AutomationRunDefinition
      "Defaults to true."
      enabled: Boolean
      "Defaults to PT30M."
      timeout: String
      "Defaults to LATEST."
      overlap: AutomationOverlap
      "Project IDs tagged on timeline results. Empty when disabled and null for invalid declarations or action delegations."
      resultProjectIds: [ID!]
      "Next observed deadline as a UTC timestamp; null when none is armed or inspection is unavailable."
      nextRunAt: String
      "Whether an execution is active; null when observation is unavailable."
      running: Boolean
      "Retained runs for this owner and job, newest first."
      runs("Retained execution filters." where: AutomationRunWhere, "Nonnegative runs to skip." offset: Int = 0, "Maximum runs, 1 through 100." limit: Int = 20): AutomationRunPage!
    }
    "Named declarations in name order."
    type AutomationPage {
      "Declarations on this page."
      nodes: [Automation!]!
      "Number of matching declarations skipped."
      offset: Int!
      "Number of declarations on this page."
      count: Int!
      "Matching declarations before pagination."
      totalCount: Int!
    }
    "A page of retained automation executions."
    type AutomationRunPage {
      "Runs on this page."
      nodes: [AutomationRun!]!
      "Number of retained runs before pagination; excludes already pruned history."
      totalCount: Int!
      "Number of matching runs skipped."
      offset: Int!
      "Number of runs on this page."
      count: Int!
    }
    "Retained execution details. Model choices and definitions can differ from the current declaration."
    type AutomationRun {
      "Source-relative Aside URL for this retained execution."
      handle: String!
      "Exact retained run ID."
      id: ID!
      "Job name at launch."
      name: String!
      "Existing current declaration with this owner/name, or null after removal."
      automation: Automation
      "Current saved action or projected occurrence owning this execution; null for instance/project jobs or if no longer resolvable."
      action: Action
      "Absolute path to retained run.json metadata."
      filePath: String!
      "Observed process outcome. UNOBSERVED means a previous daemon did not record a final outcome."
      status: AutomationRunStatus!
      "Scheduled occurrence, or forced dispatch time, as a UTC timestamp."
      scheduledFor: String!
      "Observed dispatch start as a UTC timestamp."
      startedAt: String!
      "Observed completion as a UTC timestamp, when recorded."
      finishedAt: String
      "Dispatch lateness in milliseconds."
      latenessMs: Float!
      "Failure details, when present."
      error: String
      "Why a successful action automation could not mark its action done; null when completion succeeded or does not apply."
      completionError: String
      "ID of the timeline entry saved for this run, if any."
      resultEntryId: ID
      "Why the timeline result could not be saved, independent of the process outcome."
      resultError: String
      "Resolved execution working directory at launch."
      cwd: String
      "Exact agent prompt captured at launch, including the automation or delegation URL, instruction artifact URL and inline instructions."
      launchedPrompt: String
      "Model selection name at launch; may no longer be selectable."
      model: String
      "Executable used at launch, when recorded."
      command: String
      "Arguments passed to the executable."
      args: [String!]
      "Observed process ID at launch, when recorded."
      pid: Int
      "Observed exit code, when recorded."
      exitCode: Int
      "Observed termination signal, when recorded."
      signal: String
      "Absolute server path for retained standard output; use output for MCP access. May not exist when launch failed before logging."
      stdoutLog: String!
      "Absolute server path for retained standard error; use output for MCP access. May not exist when launch failed before logging."
      stderrLog: String!
      "Read retained output in bounded byte ranges. Missing streams are empty; a pruned run returns null."
      output("Retained output stream." stream: AutomationLogStream!, "Nonnegative byte offset." offset: Int = 0, "Requested bytes, 1 through 65536; up to three extra complete a UTF-8 character." limit: Int = 16384): AutomationLogPage

    }
    "A bounded UTF-8 view of one retained output stream. Offsets count bytes, not characters. A page may read up to three extra bytes to finish a code point. Use nextOffset to continue; active logs may grow between reads."
    type AutomationLogPage {
      "Decoded output from this byte range."
      text: String!
      "Byte offset at which this page started."
      offset: Int!
      "Byte offset for the next page."
      nextOffset: Int!
      "Observed stream size in bytes."
      totalBytes: Int!
    }

    "Effective instance settings, with application defaults for absent values."
    type InstanceSettings {
      "Webapp settings shared by every browser viewing this instance."
      webapp: WebappSettings!
      "Prefix for scheduled Calendar event titles; defaults to ▢ followed by a space. Set with UpdateInstanceInput.settings.scheduledEventTitlePrefix."
      scheduledEventTitlePrefix: String!
      "Prefix for completed Calendar event titles; defaults to ✓ followed by a space. Set with UpdateInstanceInput.settings.doneEventTitlePrefix."
      doneEventTitlePrefix: String!
    }
    "Instance-owned webapp settings. Absent lists read as empty."
    type WebappSettings {
      "Ordered sidebar sections."
      sidebar: [WebappSidebarSection!]!
      "Additional URL schemes allowed in rendered Markdown and its inline HTML."
      allowedLinkSchemes: [String!]!
    }
    "A sidebar group with an optional heading."
    type WebappSidebarSection {
      "Optional authored section heading."
      title: String
      "Shortcuts in their authored order."
      items: [WebappSidebarItem!]!
    }
    "One shortcut with exactly one timeline or entity target. Targets remain authored strings."
    type WebappSidebarItem {
      "Optional display label; the browser derives a target label when omitted."
      label: String
      "Entry timeline target, such as a smart element, explicit query attachment, or canonical Aside URL. Exclusive with entity."
      timeline: String
      "Content target to open as a page. Exclusive with timeline."
      entity: String
    }
    "Derived task lifecycle. Completed or cancelled state takes precedence over scheduled time. Recurrence templates have null status."
    enum ActionStatus {
      "Unresolved and unscheduled ordinary action or saved occurrence."
      BACKLOG
      "Unresolved with a scheduled value."
      SCHEDULED
      "Completed."
      DONE
      "Cancelled."
      CANCELLED
    }
    "Derived from whether the project has an ended timestamp."
    enum ProjectStatus {
      "No ended timestamp."
      OPEN
      "Has an ended timestamp."
      CLOSED
    }
    "Ordering by stored creation time, with ID as tie-breaker."
    enum RecordOrder {
      "Newest first."
      CREATED_DESC
      "Oldest first."
      CREATED_ASC
    }
    "Ordering of saved actions and projected occurrences before pagination. Scheduled clocks resolve in their action timezone, or the server's local zone when floating; all-day dates use local midnight. Deadlines always use the server's local zone, independent of action timezone. Repeated named-zone times use the first instant. Missing or unresolvable values are last in either direction. Creation orders put unsaved occurrences last; ties use ID. Scheduled/deadline ties use created ascending, with missing creation last, then ID ascending."
    enum ActionOrder {
      "Newest saved creation first, with ID descending for saved ties, then unsaved occurrences by ID ascending."
      CREATED_DESC
      "Oldest saved creation first, with ID ascending for ties, then unsaved occurrences by ID ascending."
      CREATED_ASC
      "Earliest resolved scheduled time first; missing schedules last."
      SCHEDULED_ASC
      "Latest resolved scheduled time first; missing schedules last."
      SCHEDULED_DESC
      "Earliest local deadline first; missing deadlines last."
      DEADLINE_ASC
      "Latest local deadline first; missing deadlines last."
      DEADLINE_DESC
    }
    "One stored segment of a template's ordered, nonoverlapping schedule history."
    type RecurrenceSchedule { ${recurrenceFields} }
    "One recurrence schedule whose start matches its RRULE pattern. Initial lists are ordered, nonoverlapping, and cannot mix all-day and timed schedules. Append starts at or after now and closes an overlapping final schedule."
    input RecurrenceScheduleInput { ${recurrenceFields} }
    "Immutable recurrence identity and whether this occurrence has been saved."
    type Occurrence {
      "Existing recurrence template action; null with a consistency diagnostic when the saved target is missing or is not a valid template. Use template.id as templateId when filtering or updating an occurrence."
      template: Action
      "Original date for all-day, wall minute for floating time, or exact UTC instant for zoned recurrence. Copy without recomputing."
      original: String!
      "Original IANA zone for zoned recurrence, otherwise null."
      timezone: String
      """
      True for an unsaved occurrence computed from its template's recurrence. Lists use the projection bounds described on Query.actions; exact IDs resolve independently. Its values and context derive from the current template; created is null and reading it never creates a saved action.
      False for a saved occurrence, regardless of its scheduled time or whether it is unresolved, completed, or cancelled. Use Action.status for lifecycle state.
      A successful edit through updateAction or updateOccurrence saves the occurrence and returns projected: false with a saved ID and handle, preserving its template/original identity. Projected IDs are transient. The URL by original occurrence remains usable after saving. Copy template.id/original for identity-based edits rather than deriving them from scheduled.
      This field is computed, never stored or accepted as an edit input. Ordinary actions and templates have Action.occurrence: null.
      """
      projected: Boolean!
    }
    "Attachment retrieval metadata; bytes are not included in GraphQL responses."
    type Attachment {
      "Saved records directly referencing this exact attachment. Files never originate links; projected actions are excluded as sources."
      backlinks("Nonnegative sources to skip." offset: Int = 0, "Maximum sources, 1 through 100." limit: Int = 20): LinkPage!
      "Exact indexed filename."
      filename: String!
      "Source-relative Aside attachment URL when valid."
      handle: String
      "Validated absolute regular-file path on this server; null when retrieval fails."
      filePath: String
      "Retrieval problem and recovery guidance, when present."
      error: String
    }
    "The artifact's primary content: Markdown or a file. Supporting attachments are available separately through Artifact.attachments."
    union ArtifactContent = MarkdownContent | Attachment
    "Markdown supplying an artifact's primary content."
    type MarkdownContent {
      "Complete artifact Markdown, preserving its parsed text."
      text: String!
    }
    "Exact link classification relative to the enclosing project."
    enum ProjectRelationDirection {
      "Only this project declares the link."
      OUTGOING
      "Only the other project declares the link."
      INCOMING
      "Both projects declare links to each other."
      BIDIRECTIONAL
    }
    "One related project, combining reciprocal declarations. Links can form cycles. Missing targets are omitted and reported by validation."
    type ProjectRelation {
      "Existing related project."
      project: Project!
      "Direction of authored declarations, useful for discovery."
      direction: ProjectRelationDirection!
      "Description authored by this project; null without an outgoing declaration."
      outgoingDescription: String
      "Description authored by the other project; null without an incoming declaration."
      incomingDescription: String
    }
    "Distinct related projects after filtering."
    type ProjectRelationPage {
      "Relationships on this page."
      nodes: [ProjectRelation!]!
      "Number of matching relationships skipped."
      offset: Int!
      "Number of relationships on this page."
      count: Int!
      "Matching relationships before pagination."
      totalCount: Int!
    }
    "How the author marked the extent of a Markdown region."
    enum RegionKind {
      "The contents of a div, excluding the enclosing tags."
      BLOCK
      "A heading and its content up to the next heading of equal or higher rank."
      SECTION
    }
    "A reusable portion of a record’s Markdown declared with data-region."
    type Region {
      "Unique identifier within the source record."
      id: ID!
      "Source-relative Aside URL for linking or embedding this region."
      handle: String!
      "Whether a div or heading defines the region."
      kind: RegionKind!
      "Source Markdown without expanding embedded regions."
      body: String!
    }
    "A first-class record that can originate or receive content links. Select shared fields directly and use concrete fragments for entity-specific fields."
    interface LinkTarget {
      "Exact record ID."
      id: ID!
      "Source-relative Aside URL; unsaved actions resolve by original occurrence identity."
      handle: String!
      "Complete Markdown body, including an empty body for file-only artifacts."
      body: String!
      "Creation timestamp; null for an unsaved action occurrence."
      createdAt: String
      "One-line index summary; null when unavailable."
      description: String
      "Absolute saved record path; null for unsaved action projections."
      filePath: String
      ${referenceFields}
    }
    "Referenced attachments, sorted by canonical handle. Files are targets only."
    type AttachmentPage {
      "Attachments on this page."
      nodes: [Attachment!]!
      "Number of matching attachments skipped."
      offset: Int!
      "Number of attachments returned."
      count: Int!
      "Matching attachments before pagination."
      totalCount: Int!
    }
    "Direct Markdown links or their persistent sources, sorted by canonical handle. Contextual associations are separate."
    type LinkPage {
      "Targets or sources on this page."
      nodes: [LinkTarget!]!
      "Number of matching links skipped."
      offset: Int!
      "Number of links on this page."
      count: Int!
      "Matching links before pagination."
      totalCount: Int!
    }

    "How an entry relates to a project or action. Both kinds can apply to the same pair."
    enum EntryRelationshipKind {
      "The entry explicitly tags the record in its metadata."
      TAGGED
      "The entry body contains a local Aside URL pointing directly to the project or action."
      MENTIONED
    }
    ${['Entry', 'Project', 'Action'].map(type => {
      const name = type === 'Entry' ? 'EntryRelationship' : `Entry${type}Relationship`;
      return `
      "One related ${type.toLowerCase()} and all the reasons it matched."
      type ${name} {
        "The related record."
        ${type.toLowerCase()}: ${type}!
        "All applicable kinds, TAGGED before MENTIONED, even when filtering by one kind."
        relationships: [EntryRelationshipKind!]!
      }
      "Distinct related ${type === 'Entry' ? 'entries' : type.toLowerCase() + 's'} after relationship and record filtering."
      type ${name}Page {
        "Matching relationships on this page."
        nodes: [${name}!]!
        "Matching records before pagination."
        totalCount: Int!
        "Matching records skipped."
        offset: Int!
        "Number of records on this page."
        count: Int!
      }
      "Predicates over related records before pagination. Both predicates use the same relationship restriction."
      input ${name}Filter {
        "Restrict to this kind. Alone, require at least one such relationship. Omit for either kind."
        relationship: EntryRelationshipKind
        "Require a matching related record. An empty predicate matches any record."
        some: ${type}Where
        "Require no matching related record. Fails when diagnostics prevent confirming absence."
        none: ${type}Where
      }`;
    }).join('\n')}
    "A timestamped Markdown entry providing context for linked projects and actions."
    type Entry implements LinkTarget {
      ${referenceFields}
      ${recordIdentity()}
      "Creation timestamp and exact entry ID."
      createdAt: String!
      "Complete entry Markdown."
      body: String!
      "Projects explicitly tagged or mentioned by this entry."
      projects(${entryRelation('Project')}): EntryProjectRelationshipPage!
      "Actions explicitly tagged or mentioned by this entry."
      actions(${entryRelation('Action')}): EntryActionRelationshipPage!
      "Artifacts associated through this entry’s references to an artifact or its attachments."
      artifacts(${relation('Artifact')}): ArtifactPage!
    }
    "An ongoing effort with durable context, linked entries, and associated actions."
    type Project implements LinkTarget {
      ${referenceFields}
      ${recordIdentity()}
      "Stored named automation declarations. Closing the project pauses future runs."
      automations("Exact declaration name filter." where: AutomationWhere, "Nonnegative declarations to skip." offset: Int = 0, "Maximum declarations, 1 through 100." limit: Int = 20): AutomationPage!
      "Retained automation executions, including removed declarations; newest first."
      automationRuns("Retained execution filters." where: AutomationRunWhere, "Nonnegative runs to skip." offset: Int = 0, "Maximum runs, 1 through 100." limit: Int = 20): AutomationRunPage!
      "Display name."
      name: String!
      "Creation wall timestamp."
      createdAt: String!
      "Closure wall timestamp, or null for an open project."
      endedAt: String
      "Complete project Markdown."
      body: String!
      "OPEN when endedAt is null, otherwise CLOSED."
      status: ProjectStatus!
      "Actions associated through shared entry tags and live recurrence-template inheritance."
      actions(${relation('Action')}): ActionPage!
      "Entries tagged with or referencing this project."
      entries(${entryRelation('Entry')}): EntryRelationshipPage!
      "Artifacts associated through entry tags or project-body references."
      artifacts(${relation('Artifact')}): ArtifactPage!
      "Distinct related projects with direction and both authored descriptions."
      relatedProjects("Match these authored directions before pagination; omit for any, [] for none." direction: [ProjectRelationDirection!], ${relation('Project')}): ProjectRelationPage!
    }
    "A unit of work, a recurrence template, or an occurrence. Unsaved occurrences are computed within the Query.actions projection bounds."
    type Action implements LinkTarget {
      "Retained delegation runs, including after the declaration is cleared; templates include all occurrence runs."
      delegationRuns("Filters applied before pagination." where: AutomationRunWhere, "Nonnegative matching runs to skip." offset: Int = 0, "Maximum runs, 1 through 100." limit: Int = 20): AutomationRunPage!
      "Prompt-only automation defined on this action, called delegation and inherited by unsaved projections. Invalid saved declarations return null with diagnostics."
      delegation: Automation
      ${referenceFields}
      ${recordIdentity(true)}
      "Non-null identifies an action template: an ordered schedule history, with [] meaning dormant. Null for ordinary actions and occurrences. Templates have null status, scheduled, and occurrence; use ActionWhere.recurrenceExists to find them."
      recurrence: [RecurrenceSchedule!]
      "Occurrence identity and projection state; null for ordinary actions and recurrence templates. Current timing is independent."
      occurrence: Occurrence
      "Display name and Calendar event title."
      name: String!
      "Creation wall timestamp; null for an unsaved occurrence."
      createdAt: String
      ${scheduling('stored')}
      "Complete action Markdown."
      body: String!
      "Derived task lifecycle. Null for action templates, including dormant recurrence: []; otherwise completion or cancellation takes precedence over scheduled time."
      status: ActionStatus
      "Projects associated through entries, including live template inheritance for occurrences."
      projects(${relation('Project')}): ProjectPage!
      "Entries tagged with or referencing this action."
      entries(${entryRelation('Entry')}): EntryRelationshipPage!
      "Artifacts associated through entry tags or action-body references. Unsaved projections inherit their template's contextual artifacts without adding persistent backlinks."
      artifacts(${relation('Artifact')}): ArtifactPage!
    }
    "Maintained content with a stable handle, optional Markdown body, and optional file attachments."
    type Artifact implements LinkTarget {
      ${referenceFields}
      ${recordIdentity()}
      "Display name."
      name: String!
      "Creation wall timestamp."
      createdAt: String!
      "Complete artifact Markdown, even when a file supplies the primary content."
      body: String!
      "Primary content: a nonblank body returns MarkdownContent; a blank body with exactly one indexed attachment returns Attachment. Otherwise null means there is no single primary content. File bytes are not included. Author or clear Markdown with CreateArtifactInput.body or UpdateArtifactInput.body."
      primaryContent: ArtifactContent
      "Indexed attachments with validated retrieval paths or errors; no file bytes."
      attachments: [Attachment!]!
      "Projects associated through tagged entries or project-body references."
      projects(${relation('Project')}): ProjectPage!
      "Actions associated through tagged entries or action-body references."
      actions(${relation('Action')}): ActionPage!
      "Entries referencing this artifact or its attachments; contextual navigation is separate from exact backlinks."
      entries(${relation('Entry')}): EntryPage!
    }
    ${['Entry', 'Project', 'Action', 'Artifact'].map(type => `
      "One page of ${type.toLowerCase()} records.${type === 'Action' ? ' Includes eligible unsaved occurrences within the Query.actions projection bounds.' : ''} Nested collections paginate independently."
      type ${type}Page {
        "Matching records on this page."
        nodes: [${type}!]!
        "Matches before pagination; check extensions.complete before treating counts as complete."
        totalCount: Int!
        "Number of matching records skipped."
        offset: Int!
        "Actual number of records returned on this page."
        count: Int!
      }
      "Predicates over the full related set, independent of its returned page. An empty predicate matches every related record."
      input ${type}RelationFilter {
        "Require at least one matching related record."
        some: ${type}Where
        "Require no matching related record; {} means no related records. Fails when record diagnostics prevent confirming absence."
        none: ${type}Where
      }
    `).join('\n')}
    "Native entry browsing conditions, applied before pagination. Project and action are mutually exclusive."
    input EntryBrowseWhere {
      "Inclusive native entry timestamp lower bound. A calendar date starts at the beginning of that day."
      createdFrom: String
      "Inclusive native entry timestamp upper bound. A calendar date includes its entire day."
      createdTo: String
      "Exact project ID referenced by entry metadata or bounded Markdown links and mentions."
      projectId: ID
      "Exact action ID referenced by entry metadata or bounded Markdown links and mentions."
      actionId: ID
      "One case-insensitive literal phrase matched against entry ID, index description, and Markdown. Whitespace around the phrase is ignored; this is not a regular expression."
      contains: String
    }
    "Entry filters. Siblings are ANDed; null optional filters are omitted."
    input EntryWhere {
      ${commonWhere('Entry')}
      ${associationIds('project', 'explicitly tagged project')}
      ${associationIds('action', 'explicitly tagged action')}
      "Filter through projects explicitly tagged or mentioned by this entry."
      projects: EntryProjectRelationshipFilter
      "Filter through actions explicitly tagged or mentioned by this entry."
      actions: EntryActionRelationshipFilter
      "Filter through directly referenced artifacts."
      artifacts: ArtifactRelationFilter
      "Native project/action focus and literal quick search, including inline references and entry IDs."
      browse: EntryBrowseWhere
      ${booleanWhere('Entry')}
    }
    "Predicates over linked projects. Both predicates use the same direction restriction before pagination."
    input RelatedProjectFilter {
      "Match any listed direction exactly. Omit for all, [] for none. Alone, require at least one matching link."
      direction: [ProjectRelationDirection!]
      "Require a matching linked project. An empty predicate matches any project."
      some: ProjectWhere
      "Require no matching linked project. Fails when record diagnostics prevent confirming absence."
      none: ProjectWhere
    }
    "Project filters. Siblings are ANDed; null optional filters are omitted."
    input ProjectWhere {
      ${commonWhere('Project')}
      ${dates('ended')}
      "Match any listed project state. [] matches nothing."
      status: [ProjectStatus!]
      "Match any existing project this project links to, including reciprocal links. [] means no outgoing links to existing projects."
      outgoingProjectIds: [ID!]
      "Match any existing project linking to this project, including reciprocal links. [] means no incoming links from existing projects."
      incomingProjectIds: [ID!]
      "Filter through associated actions."
      actions: ActionRelationFilter
      "Filter through tagged or referencing entries."
      entries: EntryRelationshipFilter
      "Filter through associated artifacts."
      artifacts: ArtifactRelationFilter
      "Filter through declared and reverse project links."
      relatedProjects: RelatedProjectFilter
      ${booleanWhere('Project')}
    }
    "Match recurrence occurrences; ordinary actions and templates do not match even an empty predicate. Sibling fields are ANDed."
    input OccurrenceWhere {
      "True selects projections; false selects saved occurrences. Omit for either."
      projected: Boolean
      "Exact recurrence template action ID."
      templateId: ID
      "Exact Action.occurrence.original value: all-day date, floating wall minute, or UTC instant. Sibling templateId and projected predicates are ANDed."
      original: String
    }
    "Action filters applied to saved actions, templates, and projected occurrences before pagination."
    input ActionWhere {
      ${commonWhere('Action')}
      "True selects all action templates with non-null recurrence, including dormant [] and ended schedule histories; false selects ordinary actions and saved or projected occurrences. Omit or pass null for no restriction."
      recurrenceExists: Boolean
      "Filter recurrence occurrence metadata. {} selects all occurrences."
      occurrence: OccurrenceWhere
      ${dates('scheduled')}
      ${dates('deadline')}
      "Match any listed task lifecycle state; [] matches nothing. Templates have null status and do not match this predicate, but negating it can include them. Use recurrenceExists: false for tasks only, or true to find templates."
      status: [ActionStatus!]
      ${associationIds('project', 'associated project')}
      "Filter through associated projects, including live template inheritance."
      projects: ProjectRelationFilter
      "Filter through tagged or referencing entries."
      entries: EntryRelationshipFilter
      "Filter through associated artifacts."
      artifacts: ArtifactRelationFilter
      ${booleanWhere('Action')}
    }
    "Artifact filters. Search covers Markdown and metadata, not attachment contents."
    input ArtifactWhere {
      ${commonWhere('Artifact')}
      ${associationIds('project', 'associated project')}
      ${associationIds('action', 'associated action')}
      "Filter through associated projects."
      projects: ProjectRelationFilter
      "Filter through associated actions."
      actions: ActionRelationFilter
      "Filter through directly referencing entries."
      entries: EntryRelationFilter
      ${booleanWhere('Artifact')}
    }

    "Outcome of a native address or place lookup. SUCCESS means candidates were returned, not that any candidate was verified or saved."
    enum GeocodeStatus {
      "Apple returned one or more candidates; inspect them before choosing."
      SUCCESS
      "Location not found. Refine the query or region hint and try again."
      NO_RESULTS
      "This platform or native helper cannot perform the lookup; inspect error for recovery."
      UNAVAILABLE
      "The native request failed, timed out or was cancelled; inspect error before retrying."
      FAILED
    }
    "Geographic hint for address or place lookup, not a guaranteed result filter."
    input GeocodeRegionInput {
      "Center latitude in decimal degrees, -90 through 90."
      latitude: Float!
      "Center longitude in decimal degrees, -180 through 180."
      longitude: Float!
      "Positive hint radius in meters, at most 20000000."
      radiusMeters: Float!
    }
    "Search Apple Maps for addresses and businesses together. Refine the query or region to investigate ambiguous results."
    input GeocodeAddressInput {
      "Address, business/venue name or category for MKLocalSearch. Include city/address context or a region hint when possible. Plain text, not URI-encoded or a Markdown label; nonblank, at most 4096 characters."
      query: String!
      "Optional region hint; its absence does not request the device's current location."
      region: GeocodeRegionInput
    }
    "One self-contained candidate in provider order. No candidate is automatically selected; Apple supplies no match-confidence score here."
    type GeocodeCandidate {
      "RFC 5870 geo URI, using latitude then longitude. This is a candidate value, not a saved record or mention."
      geo: String!
      "Candidate latitude in WGS-84 decimal degrees."
      latitude: Float!
      "Candidate longitude in WGS-84 decimal degrees."
      longitude: Float!
      "The provider's returned address, when available; compare the name, address and geographic context before choosing."
      formattedAddress: String
      "Provider name, when available."
      name: String
      "Provider country code, when available."
      countryCode: String
      "Apple Maps URL for inspecting this candidate."
      mapUrl: String!
    }
    "Read-only native lookup results. Never modifies Markdown, postal values, labels or supplied coordinates; saving a choice uses the ordinary record mutations."
    type GeocodeAddressResult {
      "Lookup outcome, independent of whether any result is the intended location."
      status: GeocodeStatus!
      "Geocoding backend, currently APPLE."
      provider: String!
      "All returned candidates, preserving provider order. Ordering is not proof of correctness."
      candidates: [GeocodeCandidate!]!
      "Failure and recovery details for FAILED or UNAVAILABLE, otherwise null."
      error: String
    }

    "Readiness of the configured semantic search prerequisites, checked without running inference or creating an index. This is a point-in-time check, not a guarantee that a later query succeeds."
    type SemanticSearchAvailability {
      "Whether native index support, Ollama connectivity, and the configured model's metadata are available."
      available: Boolean!
      "Machine-readable readiness result."
      reason: SemanticAvailabilityReason!
      "Human-readable explanation of the readiness result."
      message: String!
      "Required user action when unavailable, or null when ready. Informational only; no installation or service startup is performed."
      recovery: String
      "Configured embedding model name."
      model: String!
    }
    "Result of checking semantic search prerequisites."
    enum SemanticAvailabilityReason {
      "The configured prerequisites are available; no inference was run."
      AVAILABLE
      "The native search engine is unsupported on this platform."
      UNSUPPORTED_PLATFORM
      "The packaged native search engine could not be loaded."
      INDEX_UNAVAILABLE
      "The configured Ollama service could not be reached within the probe timeout."
      OLLAMA_UNREACHABLE
      "Ollama is reachable but the configured embedding model is not installed."
      MODEL_MISSING
      "The configured model name or endpoint is invalid."
      CONFIGURATION_ERROR
      "Ollama returned an error or invalid metadata."
      OLLAMA_ERROR
    }
    "Saved record kinds available to unified search. Unsaved recurring projections and attachment bytes are excluded."
    enum SearchRecordKind {
      "A captured entry, indexed individually within its weekly file."
      ENTRY
      "A saved project."
      PROJECT
      "A saved action or recurrence template."
      ACTION
      "An artifact's Markdown body and metadata, excluding attachment bytes."
      ARTIFACT
    }
    "Per-entity eligibility filters for unified search. Omit or use {} for all saved kinds. When any non-null group is supplied, only those groups participate; groups are combined by union, and each group uses its existing entity filter contract. Null groups are omitted."
    input SearchWhere {
      "Eligible saved entries, using the same filters as Query.entries."
      entries: EntryWhere
      "Eligible saved projects, using the same filters as Query.projects."
      projects: ProjectWhere
      "Eligible saved actions and templates, using the same filters as Query.actions; unsaved projections are excluded from search results."
      actions: ActionWhere
      "Eligible saved artifacts, using the same filters as Query.artifacts."
      artifacts: ArtifactWhere
    }
    "Select saved records in one explicitly identified instance and replace text in their Markdown bodies."
    input BulkMarkdownEditInput {
      "Canonical instance path from Query.instances."
      instancePath: String!
      "Supply at least one kind. An empty filter for a kind selects all its saved records."
      select: SearchWhere!
      "One literal string or regular expression."
      find: BulkMarkdownFind!
      "Text to substitute for each match. An empty value removes matches. Regex edits can reuse captures with $1 or $<name>."
      replacement: String!
    }
    "Exactly one nonempty match expression."
    input BulkMarkdownFind @oneOf {
      "Exact, case-sensitive text."
      literal: String
      "An ECMAScript regular expression without delimiters or flags, applied to each body."
      regex: String
    }
    "One proposed Markdown body replacement."
    type BulkMarkdownChange {
      "Canonical record handle."
      handle: String!
      "Canonical absolute path of the containing source file."
      filePath: String!
      "Up to 2,048 UTF-16 code units before replacement. Omit offset to start near the first change."
      before("Nonnegative UTF-16 offset in the original body." offset: Int): String!
      "Up to 2,048 UTF-16 code units after replacement. Omit offset to start near the first change."
      after("Nonnegative UTF-16 offset in the proposed body." offset: Int): String!
      "Starting UTF-16 offset used when before or after omits offset."
      textOffset: Int!
      "Original body length in UTF-16 code units."
      beforeLength: Int!
      "Proposed body length in UTF-16 code units."
      afterLength: Int!
      "Whether the default before or after excerpt omits part of the body."
      textTruncated: Boolean!
    }
    "A page of proposed Markdown body replacements."
    type BulkMarkdownChangePage {
      "Changes on this page, in stable plan order."
      nodes: [BulkMarkdownChange!]!
      "Number of changes skipped."
      offset: Int!
      "Number of changes returned."
      count: Int!
      "All proposed changes before pagination."
      totalCount: Int!
    }
    "Read-only preview of a bulk Markdown find-and-replace."
    type BulkMarkdownEditPreview {
      "Plan ID, or null when the edit has blockers or would make no changes."
      planId: ID
      "Number of saved records whose Markdown bodies would change."
      affectedRecords: Int!
      "Number of files whose Markdown bodies would change."
      affectedFiles: Int!
      "Problems that must be resolved before applying."
      blockers: [String!]!
      "Before-and-after text for the affected records."
      changes("Nonnegative number of changes to skip." offset: Int = 0, "Maximum changes, 1 through 100." limit: Int = 20): BulkMarkdownChangePage!
    }
    "Confirmed results of applying a bulk Markdown edit."
    type BulkMarkdownEditPayload {
      "Number of saved records changed."
      changedRecords: Int!
      "Number of distinct source files changed."
      changedFiles: Int!
      ${mutationError}
    }
    "Saved record kinds that can be deleted."
    enum DeletableRecordKind {
      "An entry stored in a weekly Markdown file."
      ENTRY
      "A saved project."
      PROJECT
      "A saved action or recurrence template."
      ACTION
      "A saved artifact."
      ARTIFACT
    }
    "Kind of source that authored an incoming reference."
    enum ManagedBacklinkSourceKind {
      "A saved entry."
      ENTRY
      "A saved project."
      PROJECT
      "A saved action or recurrence template."
      ACTION
      "A saved artifact."
      ARTIFACT
      "The selected instance's manifest or instructions."
      INSTANCE
    }
    "An incoming managed reference from Markdown, typed metadata, or instance settings."
    type ManagedBacklink {
      "Kind of the record or instance that authored the reference."
      sourceKind: ManagedBacklinkSourceKind!
      "Handle of the source that authored the reference."
      sourceHandle: String!
      "Absolute server path of the source file."
      filePath: String!
      "Authored field containing the reference."
      field: String!
      "Exact referenced record or attachment handle."
      targetHandle: String!
    }
    "A page of managed incoming references."
    type ManagedBacklinkPage {
      "Canonical handle used to inspect incoming references."
      targetHandle: String!
      "Whether all relevant source could be checked."
      complete: Boolean!
      "Why the reference observation is incomplete, or null when complete."
      issue: String
      "References on this page."
      nodes: [ManagedBacklink!]!
      "Number of references skipped."
      offset: Int!
      "Number of references returned."
      count: Int!
      "Total references observed before pagination."
      totalCount: Int!
    }
    "Read-only check of whether a saved record can be deleted."
    type DeleteRecordCheck {
      ${deletionFields}
      "Null when the check completed and no blockers were found."
      blocker: String
    }
    "Result of guarded record deletion."
    type DeleteRecordPayload {
      ${deletionFields}
      "Whether the record removal was confirmed. Inspect the mutation receipt for other saved effects."
      deleted: Boolean!
      "Null on success. Explains a blocker or a write failure."
      error: String
    }
    "One explicit ordering strategy across eligible records. Semantic ranking changes order, not filter membership or totalCount; it never falls back to regex."
    input SearchRanking @oneOf {
      "Natural-language information need, 1 through 4000 characters. Requires the local embedding model and ranks by each record's best passage similarity."
      semantic: String
      "Deterministic field ordering without embedding inference."
      order: SearchOrder
    }
    "Ordering across saved records. Creation ties use ID then kind. Scheduled/deadline orders use ActionOrder clock rules, put non-actions or missing values last in either direction, and break ties by creation ascending, ID, then kind."
    enum SearchOrder {
      "Newest creation first."
      CREATED_DESC
      "Oldest creation first."
      CREATED_ASC
      "Earliest resolved action schedule first; missing values last."
      SCHEDULED_ASC
      "Latest resolved action schedule first; missing values last."
      SCHEDULED_DESC
      "Earliest local action deadline first; missing values last."
      DEADLINE_ASC
      "Latest local action deadline first; missing values last."
      DEADLINE_DESC
    }
    "One globally ordered page across eligible saved entity types. Counts describe filter membership before semantic ranking, rather than a similarity threshold."
    type SearchPage {
      "Embedding model used for semantic ranking, or null when no inference was needed."
      model: String
      "Number of source chunks considered by semantic indexing; zero when no inference was needed."
      indexedChunks: Int!
      "All saved records satisfying the per-entity filters, before ranking and pagination. Semantic ranking does not impose a match threshold."
      totalCount: Int!
      "Number of records returned on this page."
      count: Int!
      "Number of globally ordered records skipped."
      offset: Int!
      "Unique records in the selected global order, after pagination."
      nodes: [SearchHit!]!
    }
    "One saved record in the unified search page."
    type SearchHit {
      "Saved record kind."
      kind: SearchRecordKind!
      "Exact record ID, without its handle prefix."
      id: ID!
      "Canonical Aside record handle."
      handle: String!
      "Display name or entry label."
      name: String!
      "Index description."
      description: String!
      "Best matching source passage for semantic ranking, or a short source excerpt for field ordering."
      snippet: String!
      "Cosine similarity of the best matching passage for semantic ranking, or null for field ordering. Not a confidence probability or calibrated threshold across queries."
      score: Float
      "Saved source record from this request's snapshot, or null if unavailable. Follow this to read full content and relationships."
      record: LinkTarget
    }
    ${systemInfoSDL}
    "Read-only access. System information, introspection, instances, activeInstance and geocodeAddress work without a selection. Bulk Markdown previews specify an instance. Other record queries use the selected instance."
    type Query {
      "Inspect system operation and integrations without selecting or loading an instance. Only selected sections are probed."
      systemInfo: SystemInfo!
      "Look up an address, business or venue through native Apple Maps services on macOS 14+. Makes network requests without a user API key or current-location authorization. Returns candidates for agent inspection and repeated refinement, never writes records. At most five lookups per operation. Unavailable to embedded webpage queries."
      geocodeAddress("Search text and an optional region hint for this attempt." input: GeocodeAddressInput!): GeocodeAddressResult!
      "Workspace candidates together with daemon-known instances. Does not require or change the active selection."
      instances: [Instance!]!
      "This MCP session's selected instance, including its identity, settings, and instructions, or null when none. Metadata-only reads do not load records, start scheduling, or change selection."
      activeInstance: Instance
      "One saved entry by its exact timestamp ID, or null if absent."
      entry("Exact ID, as a bare ID." id: ID!): Entry
      "One saved project by exact ID, or null if absent."
      project("Exact ID, as a bare ID." id: ID!): Project
      "One saved action or exact projected occurrence, independent of list projection bounds, or null if absent."
      action("Exact saved or projected action ID, as a bare ID. A saved occurrence resolves by its projected identity too." id: ID!): Action
      "One saved artifact by exact ID, or null if absent."
      artifact("Exact ID, as a bare ID." id: ID!): Artifact
      "Saved entries in the active instance."
      entries(${relation('Entry')}): EntryPage!
      "Saved projects in the active instance."
      projects(${relation('Project')}): ProjectPage!
      """
      Actions, including templates, saved occurrences, and eligible unsaved occurrences. Reading never saves projections. Explicit filters apply to every row before the ordinary page limit and counts.
      Unsaved occurrences are expanded from recurrence history through the latest scheduledTo in where outside not. Without that end, expansion stops one calendar year after the later of today and any scheduledFrom outside not. This implicit end limits only unsaved occurrences; saved actions retain their full matching history and future.
      extensions.defaultProjectionRanges always reports any applied default, its alias-aware path, affected template IDs, and guidance to set explicit schedule dates. Empty means no default constrained eligible templates. Exact ids resolve independently of list bounds; created filters exclude unsaved occurrences. ActionRelationFilter uses the same projection bounds for its own predicates and reports defaults at paths such as projects.where.actions.some. Use explicit schedule dates for past or far-future occurrences. Ranges exceeding the query work limit fail with guidance to narrow the dates.
      """
      actions(${relation('Action')}): ActionPage!
      "Saved artifacts in the active instance."
      artifacts(${relation('Artifact')}): ArtifactPage!
      "Preview one literal or regex replacement in saved Markdown bodies. The daemon must be able to observe the selected instance and its source files."
      previewBulkMarkdownEdit("Instance, record filters, match expression, and replacement text." input: BulkMarkdownEditInput!): BulkMarkdownEditPreview
      "Read another page of a previously prepared preview. Generate a new preview if the plan has expired."
      bulkMarkdownEditPreview("Plan ID returned by Query.previewBulkMarkdownEdit." planId: ID!): BulkMarkdownEditPreview
      "List managed incoming references to a saved record or attachment in the selected instance. Returns null when the target is confirmed absent."
      managedBacklinks(
        "Exact record or attachment handle."
        handle: String!
        "For an artifact record handle, include incoming references to its attachments."
        includeAttachments: Boolean = false
        "Nonnegative references to skip."
        offset: Int = 0
        "Maximum references, 1 through 100."
        limit: Int = 20
      ): ManagedBacklinkPage
      "Check incoming managed references and other deletion blockers for a saved record in the active instance."
      recordDeletionCheck("Saved record type." kind: DeletableRecordKind!, "Exact saved record ID." id: ID!): DeleteRecordCheck
      "Unified search across saved entities. Apply existing per-entity filters, including regex, before one global ordering and page. Choose rankBy.semantic explicitly for natural-language ranking; field ordering requires no model. Semantic ranking never changes filter membership or falls back to regex. Attachment bytes and unsaved recurrence projections are excluded."
      search(
        "Per-entity eligibility filters. Omit or use {} for all saved kinds; specifying groups selects only those kinds."
        where: SearchWhere
        "One explicit ranking strategy; omission or null uses newest creation first."
        rankBy: SearchRanking = {order: CREATED_DESC}
        "Maximum records on this global page, from 1 to 100."
        limit: Int = 20
        "Nonnegative number of globally ordered records to skip."
        offset: Int = 0
      ): SearchPage!
    }
    "One Aside data directory. Identity and workspace membership do not imply active selection."
    type Instance {
      "Persistent instance ID; paths disambiguate duplicated IDs."
      id: ID!
      "Display name. Edit with UpdateInstanceInput.name."
      name: String
      "Instance discovery summary. Edit with UpdateInstanceInput.description."
      description: String
      "Canonical absolute data-directory path on this server."
      path: String!
      "Whether this is the current MCP session's selection."
      active: Boolean!
      "Effective instance settings, including application defaults."
      settings: InstanceSettings!
      "Named automation declarations authored on this instance."
      automations("Exact declaration name filter." where: AutomationWhere, "Nonnegative declarations to skip." offset: Int = 0, "Maximum declarations, 1 through 100." limit: Int = 20): AutomationPage!
      "Retained automation executions, including removed declarations; newest first."
      automationRuns("Retained execution filters." where: AutomationRunWhere, "Nonnegative runs to skip." offset: Int = 0, "Maximum runs, 1 through 100." limit: Int = 20): AutomationRunPage!
      "Execution configuration and selectable models for this instance."
      execution: Execution!
      "Per-instance instructions authored by the user. Read when entering the instance. Set at creation or replace with UpdateInstanceInput.body or bodyFile."
      body: String!
      "Included by startup discovery, .aside configuration, or --dir; selection does not change membership."
      inWorkspace: Boolean!
      "Run file format, consistency, and relationship checks without changing selection. Results are reused within the request."
      validation: InstanceValidation!
      "This instance's observed Calendar sync states and issues. Does not request authorization; global integration status is systemInfo.calendar."
      calendarSync: CalendarSyncInfo
    }
    "Result of validating one instance's files."
    type InstanceValidation {
      "Whether all checks passed."
      passed: Boolean!
      "False when a blocking manifest check prevented data checks."
      dataChecksRun: Boolean!
      "Individual checks and findings."
      checks: [ValidationCheck!]!
    }
    "One validation check."
    type ValidationCheck {
      "Check name."
      label: String!
      "Whether this check passed."
      passed: Boolean!
      "Findings or recovery details."
      details: [String!]!
    }

    "Result of webapp navigation."
    enum ShowOutcome {
      "Opened the requested URL in the host default browser."
      OPENED
      "Returned a public URL for the HTTP MCP client to open; no host browser was opened."
      RETURNED
      "The default browser could not be opened. Use showUrl to open in another local browser."
      UNAVAILABLE
    }
    "Target shared by show and showUrl: an optional entry source and timeline filter plus at most one entry, asset, artifact, or detail view. Empty input selects the active instance timeline. Local show opens the host browser; HTTP MCP returns a public URL for the client to open."
    input ShowInput {
      "Source-relative Aside URL in the active instance. Exclusive with typed target fields; may be combined with timelineSourceUrl and contains."
      handle: String
      "Exact indexed artifact attachment URL defining the timeline, including filename; for example aside:/artifact/2026-10-12-review/decisions.json. Composes with project/action and content targets, which retain it as return context."
      timelineSourceUrl: String
      "Case-insensitive literal phrase within the entry timeline, composed with its source and project/action focus."
      contains: String
      "Project timeline filter. Exclusive with actionId."
      projectId: ID
      "Action timeline filter. Exclusive with projectId."
      actionId: ID
      "Scroll to this entry. Exclusive with assetPath, artifactId, and detail."
      entryId: ID
      "Open an asset relative to the instance root. Exclusive with entryId, artifactId, and detail."
      assetPath: String
      "Open this artifact's current content. Exclusive with entryId, assetPath, and detail."
      artifactId: ID
      "Open the complete record for projectId or actionId. Exclusive with entryId, assetPath, and artifactId."
      detail: Boolean
      "Exact supporting attachment filename; requires artifactId."
      filename: String
    }
    "Navigation outcome and the requested view URL."
    type ShowPayload {
      "URL for the requested view, using the request origin for HTTP MCP."
      browserUrl: String!
      "Host browser opening or a URL returned for the client."
      outcome: ShowOutcome!
      ${mutationError}
    }
    "Calendar authorization reported by the native helper."
    enum CalendarAuthorization {
      "Permission has not been decided."
      NOT_DETERMINED
      "Access is restricted by the system."
      RESTRICTED
      "Access was denied."
      DENIED
      "Only write access is granted."
      WRITE_ONLY
      "Full Calendar access is granted."
      FULL_ACCESS
      "Unrecognized authorization state."
      UNKNOWN
      "Native Calendar access is unavailable."
      UNAVAILABLE
      "Authorization could not be determined; inspect diagnostics."
      ERROR
    }
    "Observed sync state of an action's owned Calendar event."
    enum CalendarSyncState {
      "Awaiting synchronization."
      PENDING
      "Synchronized successfully."
      SYNCED
      "Owned event removed."
      REMOVED
      "Synchronization is disabled."
      DISABLED
      "Synchronization failed; inspect the diagnostic."
      FAILED
    }
    "A visible Calendar destination. Use readable name and account to select it."
    type Calendar {
      "Readable calendar name."
      name: String!
      "Readable owning account name."
      account: String!
      "Whether events can be written here."
      writable: Boolean!
      "Native calendar type."
      type: String!
      "Display color, when available."
      color: String
    }
    "Calendar problem with recovery guidance and optional native-helper diagnostics."
    type CalendarDiagnostic {
      "Diagnostic category."
      category: String!
      "What prevented the operation."
      reason: String!
      "Suggested recovery step."
      recovery: String!
      "Native-helper executable path."
      helperPath: String
      "Relevant helper log path."
      logPath: String
      "Captured helper error output."
      stderr: String
      "Helper command that failed."
      command: String
      "Process exit code, when available."
      exitCode: Int
      "Process termination signal, when available."
      signal: String
      "Authorization observed with this diagnostic."
      authorization: CalendarAuthorization
    }
    "Current Calendar synchronization state for one action."
    type CalendarActionState {
      "Saved action ID."
      actionId: ID!
      "Observed sync state."
      status: CalendarSyncState!
      "State explanation, when present."
      reason: String
      "Owned native event identifier, when known."
      eventId: String
      "Whether sync marked this state for retry."
      retry: Boolean
      "Problem and recovery guidance."
      diagnostic: CalendarDiagnostic
    }
    "Outstanding Calendar failure for an action."
    type CalendarFailure {
      "Affected action ID."
      actionId: ID!
      "Failure and recovery guidance."
      diagnostic: CalendarDiagnostic!
    }
    "Calendar consistency issue affecting an action."
    type CalendarIssue {
      "Affected action ID."
      actionId: ID!
      "Issue explanation."
      reason: String!
    }
    "Calendar change observed since the instance loaded."
    type CalendarChange {
      "Affected action ID."
      actionId: ID!
      "Observed change summary."
      summary: String!
    }
    "Machine Calendar authorization and destinations. Does not read or write events or inspect instance content."
    type SystemCalendarInfo {
      "Current Calendar authorization."
      authorization: CalendarAuthorization!
      "Resolved native-helper path, when available."
      helperPath: String
      "Null when calendars cannot be listed; [] means access succeeded with no calendars."
      calendars: [Calendar!]
      "Authorization or helper diagnostics."
      diagnostics: [CalendarDiagnostic!]!
      "Consolidated integration diagnostics, or null when none. The requestCalendarAccess mutation also records this in extensions.mutations."
      error: String
    }
    "Observed Calendar synchronization state for one instance."
    type CalendarSyncInfo {
      "Instance action sync states."
      syncStates: [CalendarActionState!]!
      "Outstanding sync failures."
      failures: [CalendarFailure!]!
      "Outstanding consistency issues."
      issues: [CalendarIssue!]!
      "Changes observed since the instance loaded."
      changes: [CalendarChange!]!
      "Consolidated instance sync failures or warnings, or null when none. Reading this field has no mutation effects."
      error: String
    }

    "Create a new Aside data directory and select it for this session."
    input CreateInstanceInput {
      "Empty or nonexistent directory. Prefer an absolute path; relative paths use the MCP session working directory. If no location was given, use a directory named aside."
      path: String!
      "Nonblank instance display name."
      name: String!
      ${descriptionInput(true)}
      "Per-instance instructions; include only instructions the user actually stated."
      body: String
      "Create the Meet Aside tutorial project and starter records."
      tutorial: Boolean = false
    }
    "Successful selection of an existing instance."
    type SelectInstancePayload {
      ${mutationError}
      "Selected instance."
      instance: Instance!
    }
    "Successful instance creation and activation. Partial failures return available saved objects and error details; saved files remain authoritative."
    type CreateInstancePayload {
      ${mutationError}
      "Created instance."
      instance: Instance!
      "Created tutorial project ID when requested."
      tutorialProjectId: ID
    }
    "Declare an open-ended project relationship. For hierarchy, the higher-level project declares the link to the lower-level project."
    input RelatedProjectInput {
      "ID of a saved project or one created in the same entry mutation."
      projectId: ID!
      "Meaning of the relationship."
      description: String!
    }
    "Create a project in entry context through capture or updateEntry. Omit unused optional fields; null is not accepted."
    input CreateProjectInput {
      ${refInput}
      ${automationsInput()}
      ${nameInput(true)}
      ${descriptionInput(true)}
      ${bodyInput()}
      "Initial outgoing project links with descriptions. Each project ID may appear only once."
      relatedProjects: [RelatedProjectInput!]
    }
    "Create an action in entry context through capture or updateEntry. Omit optional scheduling fields unless supplied by the user; null is not accepted."
    input CreateActionInput {
      ${refInput}
      "Agent delegation; omit for no delegation. Templates supply it to projected occurrences. Null is not accepted."
      delegation: DelegationInput
      "Initial ordered nonoverlapping schedule history creates an action template with null status. [] creates a dormant template; omit for an ordinary action. Templates cannot also be scheduled. Omit unused optional fields; do not pass null."
      recurrence: [RecurrenceScheduleInput!]
      ${nameInput(true)}
      ${descriptionInput(true)}
      ${bodyInput()}
      ${scheduling('create')}
    }
    "Exactly one non-null field: link an existing project or create one with entry context."
    input ProjectLinkInput @oneOf {
      "Exact saved project ID, as a bare ID."
      id: ID
      "Create and link a new project."
      create: CreateProjectInput
    }
    "Exactly one non-null field: link an existing action or create one with entry context."
    input ActionLinkInput @oneOf {
      "Exact saved action ID, as a bare ID."
      id: ID
      "Create and link a new action."
      create: CreateActionInput
    }
    "Patch entry project tags. Omitted, null, or empty add/remove lists preserve tags. Duplicate IDs or an ID in both lists are rejected. Re-adding a saved tag or removing an absent tag is harmless. Set saves the supplied order. Add retains existing order and appends new tags in the supplied order."
    input ProjectTagEditsInput {
      "Replace all project tags, linking or creating each item; [] clears. Exclusive with add/remove. Null is not accepted."
      set: [ProjectLinkInput!]
      "Link saved projects or create and link new ones in this entry's context."
      add: [ProjectLinkInput!]
      "Remove only these exact project IDs. Missing targets can also be untagged."
      remove: [ID!]
    }
    "Patch entry action tags with the same preservation and conflict rules as ProjectTagEditsInput."
    input ActionTagEditsInput {
      "Replace all action tags, linking or creating each item; [] clears. Exclusive with add/remove. Null is not accepted."
      set: [ActionLinkInput!]
      "Link saved actions or create and link new ones in this entry's context."
      add: [ActionLinkInput!]
      "Remove only these exact action IDs. Missing targets can also be untagged."
      remove: [ID!]
    }
    "Patch outgoing project relationships by project ID, preserving other links. Omitted, null, or empty upsert/remove lists preserve links. Duplicate IDs or an ID in both lists are rejected."
    input RelatedProjectEditsInput {
      "Replace all outgoing relationships; [] clears. Exclusive with upsert/remove. Null is not accepted."
      set: [RelatedProjectInput!]
      "Add a relationship or set the supplied project's relationship description; targets must exist."
      upsert: [RelatedProjectInput!]
      "Remove only these exact project IDs; removing an absent link is harmless."
      remove: [ID!]
    }
    "Capture one entry and link or create its projects and actions. Each tag list preserves order and rejects duplicate IDs. Provide exactly one body source."
    input CaptureInput {
      ${refInput}
      ${entryBodyInput()}
      ${descriptionInput(true)}
      "Project tags for this entry; each item links an existing record or creates one."
      projects: [ProjectLinkInput!]
      "Action tags for this entry; each item links an existing record or creates one."
      actions: [ActionLinkInput!]
    }
    "Edit an existing entry. Omitted fields preserve values. Collection edit objects support explicit set replacement or incremental changes."
    input UpdateEntryInput {
      ${entryBodyInput(true)}
      ${descriptionInput()}
      "Edit project tags; omit or null preserves them."
      projects: ProjectTagEditsInput
      "Edit action tags; omit or null preserves them."
      actions: ActionTagEditsInput
    }
    "Edit a project without changing its identity. Omit fields to preserve; only explicitly documented fields accept null clearing."
    input UpdateProjectInput {
      ${automationsInput(true)}
      ${nameInput()}
      "YYYY-MM-DDTHH:mm floating wall time to close the project. Null reopens it. Closing pauses future project automations."
      endedAt: String
      "Edit outgoing relationships, preserving unrelated links; omit or null preserves them."
      relatedProjects: RelatedProjectEditsInput
      ${bodyInput(true)}
      ${descriptionInput()}
    }
    "Edit instance settings. Omitted fields preserve values; null title prefixes restore their defaults."
    input InstanceSettingsInput {
      "Edit webapp settings; omit to preserve."
      webapp: WebappSettingsInput
      "Scheduled Calendar title prefix. Empty removes decoration; null restores ▢ followed by a space."
      scheduledEventTitlePrefix: String
      "Completed Calendar title prefix. Empty removes decoration; null restores ✓ followed by a space."
      doneEventTitlePrefix: String
    }
    "Replace supplied webapp declarations while preserving omitted settings."
    input WebappSettingsInput {
      "Replace the complete ordered sidebar; [] clears, omission preserves, and null is not accepted."
      sidebar: [SidebarSectionInput!]
      "Replace additional URL scheme names for rendered Markdown. Supply names without colons. Use [] to clear. Omit to preserve. Null is rejected."
      allowedLinkSchemes: [String!]
    }
    "One ordered sidebar group with an optional heading."
    input SidebarSectionInput {
      "Optional nonblank section heading."
      title: String
      "Complete ordered list of shortcuts in this section."
      items: [SidebarItemInput!]!
    }
    "Supply exactly one nonblank timeline or entity target, with an optional nonblank label."
    input SidebarItemInput {
      "Optional nonblank display label."
      label: String
      "Nonblank entry timeline target. Exclusive with entity."
      timeline: String
      "Nonblank content target. Exclusive with timeline."
      entity: String
    }
    "Update the selected instance's display metadata, instructions, settings, and automations. Its durable ID is preserved."
    input UpdateInstanceInput {
      "Nonblank display name. Omit to preserve it."
      name: String
      "Nonblank discovery summary. Omit to preserve it."
      description: String
      ${automationsInput(true)}
      "Edit effective settings; omit or null preserves them."
      settings: InstanceSettingsInput
      ${bodyInput(true)}
    }
    "Instance update result."
    type InstancePayload {
      ${mutationError}
      "Updated selected instance, when readable."
      instance: Instance
    }
    "Exact schedule identity copied from template metadata."
    input RecurrenceScheduleSelectorInput {
      "Exact authored dtstart of the stored schedule."
      dtstart: String!
      "Exact stored IANA zone; omit for floating or all-day schedules."
      timezone: String
    }
    "End a selected schedule exclusively at an instant. Extending into the past requires every added occurrence to already have a saved action."
    input RecurrenceEndInput {
      "Exact stored schedule identity."
      schedule: RecurrenceScheduleSelectorInput!
      "ISO timestamp with Z or an explicit offset, strictly after the start. Omit to use the server clock; the server derives inclusive UNTIL."
      at: String
    }
    "Exactly one non-null schedule command, validated before updating the action. Saved occurrences and their provenance remain unchanged. Whole-list replacement is unsupported."
    input RecurrenceMutationInput @oneOf {
      "Append a schedule starting at or after now and after the final stored start; automatically closes an overlapping final rule."
      append: RecurrenceScheduleInput
      "Set the selected schedule's exclusive end."
      setEnd: RecurrenceEndInput
      "Remove the exact schedule. Removing the last one leaves a dormant [] template."
      remove: RecurrenceScheduleSelectorInput
    }
    "Edit an action, saving a projected occurrence on its first edit. Omit fields to preserve; documented scheduling fields accept null clearing, and status: null applies only to templates. Templates stay unscheduled with null status."
    input UpdateActionInput {
      "Replace the complete delegation; omit to preserve, null to clear. Unsaved projections inherit their template; saved occurrences retain their own declaration."
      delegation: DelegationInput
      "Change a template's schedule history through exactly one command. append can also convert an ordinary action into a template while preserving its ID and context; supply status: null with append to clear its task lifecycle when needed. Occurrences cannot become templates. Removing the final schedule leaves recurrence: [] and null status."
      recurrence: RecurrenceMutationInput
      ${nameInput()}
      ${scheduling('update')}
      "DONE completes; CANCELLED cancels. BACKLOG reactivates and clears scheduled; SCHEDULED reactivates and requires an existing or supplied scheduled time. Null applies only to templates. Omit to preserve completion/cancellation; scheduled determines unresolved status."
      status: ActionStatus
      ${bodyInput(true)}
      ${descriptionInput()}
    }
    "Edit the exact template/original occurrence, materializing it if needed. At least one edit is required. Reuses an already saved occurrence; identity never changes when timing changes."
    input UpdateOccurrenceInput {
      "Replace the complete delegation; omit to preserve, null to clear on this saved occurrence."
      delegation: DelegationInput
      "Exact saved recurrence template Action.id, copied from Action.occurrence.template.id."
      templateId: ID!
      "Copy Action.occurrence.original: date, floating wall minute, or exact UTC instant. Do not derive from current scheduled time."
      original: String!
      ${nameInput()}
      ${scheduling('update')}
      "DONE completes; CANCELLED cancels. BACKLOG reactivates and clears scheduled; SCHEDULED reactivates and requires an existing or supplied scheduled time. Null is not accepted for occurrences. Omit to preserve completion/cancellation; scheduled determines unresolved status."
      status: ActionStatus
      ${bodyInput(true)}
      ${descriptionInput()}
    }
    "Copy a local file into artifact attachments; the original source is preserved. HTML imports grant scripts read-only access to records across the selected instance when previewed; scripts can send that data externally. Use external iframe embeds for untrusted pages."
    input ArtifactAttachmentInput {
      "Absolute path to a readable regular file on this server; any format is supported."
      source: String!
      "Single destination filename; defaults to the source basename."
      filename: String
    }
    "Link an existing prompt artifact by exact ID or create one inline. Exactly one non-null member is required. Model jobs require readable, nonblank primary text at authoring and launch."
    input ArtifactLinkInput @oneOf {
      "Exact existing Artifact.id, as a bare ID."
      id: ID
      "Create maintained prompt content in this operation; only its artifact reference is stored on the automation."
      create: CreateArtifactInput
    }
    "Create maintained content. An empty body with exactly one attachment uses that file as its content."
    input CreateArtifactInput {
      ${refInput}
      ${nameInput(true)}
      ${descriptionInput(true)}
      ${bodyInput()}
      ${attachmentsInput()}
    }
    "Edit maintained content without changing its ID. Omit fields to preserve; null is not accepted."
    input UpdateArtifactInput {
      ${nameInput()}
      ${descriptionInput()}
      ${bodyInput(true)}
      ${attachmentsInput('upsertAttachments')}
      "Remove exact existing attachment filenames; omission or [] preserves files. Rejects dangling references and importing/removing the same filename."
      removeAttachments: [String!]
    }
    ${['Capture', 'Entry'].map(type => `
      "Entry ${type === 'Capture' ? 'capture' : 'update'} result. Project/action lists include newly created records only; navigate entry for all linked records."
      type ${type}Payload {
        ${mutationError}
        "Saved entry, when readable."
        entry: Entry
        "Projects created by this operation, excluding links to existing projects."
        createdProjects: [Project!]!
        "Actions created by this operation, excluding links to existing actions."
        createdActions: [Action!]!
      }
    `).join('\n')}
    ${['Project', 'Action', 'Artifact'].map(type => `
      "${type} write result."
      type ${type}Payload {
        ${mutationError}
        "Saved ${type.toLowerCase()}, when readable."
        ${type.toLowerCase()}: ${type}
      }
    `).join('\n')}

    "Operations with effects. Top-level fields execute serially, without a transaction: earlier writes survive later failures. Inspect extensions.mutations and never blindly retry after an uncertain transport result."
    type Mutation {
      "Apply a reviewed bulk Markdown replacement. A stale or expired preview must be regenerated."
      applyBulkMarkdownEdit("Plan ID returned by Query.previewBulkMarkdownEdit." planId: ID!): BulkMarkdownEditPayload
      "Dispatch an action delegation immediately, bypassing its schedule. Leaves a projected occurrence unsaved until its first edit. Templates require an occurrence ID. Concurrent launches for one action are rejected. Successful exits mark the action done even if its fields or lifecycle changed during the run."
      runDelegation("Exact saved or projected action ID." id: ID!): AutomationRun
      "Open the requested view in the host default browser for local CLI/stdio; HTTP MCP returns its public URL with outcome RETURNED. Browser-launch failure returns UNAVAILABLE."
      show("Timeline filter and optional content view; defaults to the timeline." input: ShowInput! = {}): ShowPayload
      "Return the requested view URL without opening or navigating a browser. HTTP MCP uses the public request origin; local CLI/stdio uses localhost. Open it in the client browser of choice."
      showUrl("Same target selection as show; defaults to the active instance timeline." input: ShowInput! = {}): String
      "Explicitly request Calendar permission when undecided or write-only, then return global integration status. No instance is required; never reads or writes events. Use systemInfo.calendar for passive inspection."
      requestCalendarAccess: SystemCalendarInfo
      "Select an existing instance for this MCP session; does not change the saved startup default. Failure stops later mutation fields, preventing writes to the previous selection."
      selectInstance("Existing data directory; relative paths resolve against the MCP session working directory." path: String!): SelectInstancePayload
      "Create and activate an instance. Failure stops later fields. Saved files survive registration failure: inspect error and recover with selectInstance instead of recreating."
      createInstance("New instance location, identity, and optional instructions." input: CreateInstanceInput!): CreateInstancePayload
      "Edit or materialize one recurrence occurrence by immutable identity; creates no entry and leaves the template unchanged. A new saved ID uses the creation date and resulting name, not the original occurrence date."
      updateOccurrence("Exact occurrence and desired edits." input: UpdateOccurrenceInput!): ActionPayload
      "Edit the selected instance's name, description, instructions, settings, or named automations. Omitted fields are preserved."
      updateInstance("Desired instance changes." input: UpdateInstanceInput!): InstancePayload
      "Save a timestamped entry and link or create projects/actions in that context."
      capture("Entry content, summary, and optional project/action links." input: CaptureInput!): CapturePayload
      "Edit entry content, summary, or complete tag sets; can create newly linked projects/actions."
      updateEntry("Exact entry timestamp ID." id: ID!, "Desired entry changes." input: UpdateEntryInput!): EntryPayload
      "Edit project context, lifecycle, relationships, or automation declarations without changing its ID."
      updateProject("Exact saved project ID." id: ID!, "Desired project changes." input: UpdateProjectInput!): ProjectPayload
      "Edit an action or template. A projected occurrence ID saves that occurrence on its first edit and returns its saved ID. Calendar-bound changes synchronize through normal action handling."
      updateAction("Exact saved or projected action ID." id: ID!, "Desired action changes." input: UpdateActionInput!): ActionPayload
      "Create maintained Markdown or file content with a stable artifact handle."
      createArtifact("Artifact metadata, content, and optional file imports." input: CreateArtifactInput!): ArtifactPayload
      "Update an artifact's current content, metadata, or attachments while retaining its handle."
      updateArtifact("Exact saved artifact ID." id: ID!, "Desired artifact changes." input: UpdateArtifactInput!): ArtifactPayload
      ${['Entry', 'Project', 'Action', 'Artifact'].map(type => `
        "Delete a saved ${type.toLowerCase()} from the active instance after rechecking incoming managed references. Returns backlinks and editing guidance when blocked."
        delete${type}("Exact saved ${type.toLowerCase()} ID." id: ID!): DeleteRecordPayload
      `).join('\n')}
    }
  `);
}
