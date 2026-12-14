# GraphQL surface

Sources: [executable schema](../cli/src/graphql/sdl.ts) · [system schema](../cli/src/graphql/system-info-sdl.ts) · [persisted YAML](frontmatter.md). GraphQL names use camel case.

## Discovery

| Item | Behavior |
| --- | --- |
| `document` | Required GraphQL source text. |
| `variables` | Optional JSON object. |
| `operationName` | Optional; required to disambiguate multiple operations. |
| MCP tools | `query` for queries; `mutate` for mutations; no subscriptions. |
| Response | Structured content and JSON text; GraphQL errors mark MCP reply as error and retain available partial data. |
| Full schema | `aside://graphql/schema`: documented SDL. |
| Targeted schema | Introspection, e.g. `__type(name: "ActionWhere")`; an alternative to full SDL. |
| Field aliases | Deprecated names still work. Use only one spelling per input field, even when passing null. |
| Discovery effects | Static; no selected instance or model-vendor contact required. |
| Model choices | Use `ModelOption.selector` from `Instance.execution.models` for `execution.model`. `vendorModelId` identifies the underlying model when available. |

| MCP resource | Purpose |
| --- | --- |
| `aside://docs/records` | Find, capture, edit, and open records/files |
| `aside://docs/planning` | Schedule work, recurrence, and Calendar |
| `aside://docs/automate` | Configure and inspect automatic execution |
| `aside://docs/setup` | Instances, startup, and settings |
| `aside://docs/about` | Product concepts and rationale |

## Root queries

| Field | Result / purpose |
| --- | --- |
| `systemInfo` | Global build, daemon, installation, search prerequisites, and Calendar status; probes only selected sections. `aside on daemon PATH` uses the daemon’s environment. |
| `geocodeAddress(input:)` | Native Apple place/address candidates; no selection, record writes, API key, or current-location permission required |
| `instances` | Workspace candidates and daemon-known instances, including canonical paths and selection/membership metadata |
| `activeInstance` | This session's selected instance or null |
| `entry(id:)`, `project(id:)`, `action(id:)`, `artifact(id:)` | Exact typed record by bare ID |
| `entries`, `projects`, `actions`, `artifacts` | Typed filtered pages |
| `search(where:, rankBy:, offset:, limit:)` | Globally ordered saved-record hits across types |
| `managedBacklinks(handle:, includeAttachments:, offset:, limit:)` | Saved-record or managed-attachment Aside URL in the selected instance → `ManagedBacklinkPage` |
| `previewBulkMarkdownEdit(input:)`, `bulkMarkdownEditPreview(planId:)` | Preview one body replacement in an explicit instance and page the proposed changes. A no-op or blocked preview has no plan ID. |
| `recordDeletionCheck(kind:, id:)` | Exact saved ID in the selected instance → read-only `DeleteRecordCheck` with `blocker`, `managedBacklinks(offset:, limit:)`, and `recovery` |

| Item | Behavior |
| --- | --- |
| Record scope | Root record queries use the selected instance. Nested records and projected occurrences stay in their owning instance. Bulk Markdown previews identify the instance by canonical path. |
| Metadata discovery | Available without selection. |
| Instance fields | `active`, `inWorkspace`, instructions/settings, validation, Calendar sync, automations/history, execution context. |
| Geocode input | `query` text; optional geographic `region` hint, not a restriction. |
| Geocode result | Status and provider-ordered names, coordinates, formatted addresses, inspection URLs. |
| No match | `NO_RESULTS`; refine query and retry. |
| Selection / effects | No automatic candidate choice; rendering never geocodes. |

## Records and relationships

| Type | Selected fields |
| --- | --- |
| `Entry` | `id`, `createdAt`, `description`, `body`, `filePath`, `projects`, `actions`, `artifacts` |
| `Project` | `id`, `name`, `body`, `status`, `endedAt`, `relatedProjects`, `actions`, `entries`, `artifacts`, `automations` |
| `Action` | `id`, `name`, `body`, `status`, scheduling fields, `recurrence`, `occurrence`, `delegation`, `projects`, `entries`, `artifacts` |
| `Artifact` | `id`, `name`, `body`, `primaryContent`, `attachments`, `projects`, `actions`, `entries` |
| `ArtifactContent` | Union of `MarkdownContent {text}` and `Attachment` |
| `Attachment` | `filename`, `handle`, validated `filePath`, `backlinks`, `error` |
| `LinkTarget` | Common `id`, `handle`, `createdAt`, `description`, `body`, `filePath`, `region(id:)`, `regions`, `links`, `backlinks`, `attachmentLinks` |
| `Region` | Record-local `id`, [`handle`](urls.md#resource-urls), `kind` (`BLOCK` or `SECTION`), unexpanded Markdown `body` |
| `ProjectRelation` | `project`, `direction`, `outgoingDescription`, `incomingDescription` |

| Item | Behavior |
| --- | --- |
| `Entry.projects`, `Entry.actions` | `nodes { project { id } relationships }` or `nodes { action { id } relationships }` |
| `Project.entries`, `Action.entries` | `nodes { entry { id } relationships }` |
| `relationships` | One node per target. Lists `TAGGED` for metadata, then `MENTIONED` for a local Aside URL in the entry body pointing directly to the project or action. |
| `relationship` | Filter either direction by one reason before pagination. Omit for either. Each node retains all reasons. |
| Handles | `handle` returns a source-relative Aside URL. Typed record inputs use bare IDs. |
| Region lookup | `region(id:)` returns null for an absent or ambiguous ID. `regions` lists valid declarations in source order. |
| Nested links/backlinks | Direct Markdown links to records or attachments. Region links and embeds reference their owner. |
| Managed backlinks | `Query.managedBacklinks` covers Markdown links, local HTML links and embeds, typed metadata, and instance instructions and settings. The page identifies the requested `targetHandle`. Rows give `sourceKind`, `sourceHandle`, `filePath`, `field`, and the exact `targetHandle`. |
| Backlink target | Exact resource by default. Local file links resolve against the saved path, including case aliases on case-insensitive volumes. Set `includeAttachments: true` on an artifact to include references to its attachments. |
| Backlink completeness | Null when the target is confirmed absent. Incomplete scans report `issue` on the page and set `extensions.complete` to false with a diagnostic. |
| `relatedProjects.direction` | Exact directions on pages and in `ProjectWhere.relatedProjects`. Include `BIDIRECTIONAL` explicitly alongside `OUTGOING` or `INCOMING` for reciprocal links. |

## Filters and pages

| Item | Behavior |
| --- | --- |
| Collection arguments | `where`, `orderBy`, `offset`, `limit`; filter/order before pagination. |
| Page fields | `nodes`, `offset`, `count`, `totalCount`. |
| Next page | Continue at `offset + count` until `totalCount`, including nested pages. |
| Counts | Matches before pagination; check [completeness](#responses-and-failures). |
| Page defaults/limits | Omitted and null offsets and limits use the [defaults](configuration.md#behavior-defaults). |

| Predicate | Meaning |
| --- | --- |
| `ids` | Exact IDs; `[]` matches nothing |
| `createdFrom` / `createdTo` | Inclusive authored-date bounds; similarly `ended`, `scheduled`, and `deadline` on relevant types |
| `regex` | Case-insensitive ECMAScript pattern over authored text; excludes attachment bytes |
| `search` | Deprecated alias for `regex`; cannot coexist with it in the same filter |
| `and`, `or`, `not` | Boolean composition; siblings are ANDed; `and: []` is true, `or: []` false |
| `projectIds`, `actionIds` | Entry filters match explicit tags only. `[]` means no association. |
| `outgoingProjectIds`, `incomingProjectIds` | Match any existing target in the given direction, including reciprocal links. `[]` means no links in that direction. |
| `RelatedProjectFilter.direction` | Restricts both `some` and `none`. Alone, requires a matching link. Omit for all directions, `[]` for none. |
| `projects`, `actions`, `entries`, `artifacts`, `relatedProjects` | Typed relationship predicates with `some` / `none` over the full related set |
| Entry tags and mentions | Place `relationship` alongside `some` or `none` in either direction, e.g. `projects: {relationship: TAGGED, some: {ids: [$id]}}`. |
| `status` | Match any listed project state (`OPEN`, `CLOSED`) or action state (`BACKLOG`, `SCHEDULED`, `DONE`, `CANCELLED`). `[]` matches nothing. |
| `EntryWhere.browse` | Native `projectId` or `actionId` focus, literal `contains`, and entry timestamp bounds, including inline references |
| `ActionWhere.recurrenceExists` | Template presence, including dormant `[]` |
| `ActionWhere.occurrence` | `templateId`, exact `original`, and/or `projected`; `{}` matches any occurrence |

| Item | Behavior |
| --- | --- |
| `some: {}` | At least one related record. |
| `none: {}` | No related records; incomplete diagnostics prevent confirmed absence. |
| Omitted/null filter | Unrestricted. |
| Date bounds | `YYYY-MM-DD`. |
| Record order | `CREATED_DESC` default; `CREATED_ASC` supported. |
| Additional action orders | `SCHEDULED_ASC/DESC`, `DEADLINE_ASC/DESC`. |
| Missing dates / ties | Missing values last in either direction; deterministic ID ties. |
| Unsaved occurrence | No creation time. |

### Projection schedule ranges

| Item | Behavior |
| --- | --- |
| Collection members | Saved actions, templates, projected occurrences. |
| Expansion bounds | Positive schedule predicates through Boolean branches. |
| Non-bounding predicates | `not` and related-record predicates do not bound parent expansion. |
| Implicit upper bound | One calendar year after today or a later positive lower bound; applies only to unsaved projections. |
| Exact action lookup | Resolves projection IDs independently of collection ranges. |
| `extensions.defaultProjectionRanges` | Implicit ends excluding matches; aliased paths and affected templates. |
| Completeness | An implicit projection end does not make the response incomplete. |
| Chosen review period | Supply explicit `scheduledFrom` and `scheduledTo`. |
| Template lifecycle | Null status; negated status predicates can include templates. |
| Work-only query | Add `recurrenceExists: false`. |

## Search

| Item | Behavior |
| --- | --- |
| `SearchWhere` groups | `entries`, `projects`, `actions`, `artifacts`; typed filters above. |
| No groups | Search all saved kinds. |
| Non-null groups | Union of only supplied kinds. |
| `rankBy` | Exactly one: `semantic` plain language, or `order` creation/schedule/deadline. |
| Page fields | `nodes`, `totalCount`, `count`, `offset`, `model`, `indexedChunks`. |
| Hit fields | `kind`, `handle`, `snippet`, `score`, typed `record`. |
| Counts | Eligibility before ranking; counts-only selections skip inference. |
| Semantic ranking | No hidden match threshold or language fallback. |
| Excluded content | Attachment bytes and unsaved projections. |
| Unavailable | `SEMANTIC_SEARCH_UNAVAILABLE` with reason/recovery/model. |
| Model service failure | `SEMANTIC_SEARCH_FAILED`. |

## Mutations

| Mutation | Main input / result |
| --- | --- |
| `selectInstance(path:)` | Existing directory → selection receipt |
| `createInstance(input:)` | `path`, `name`, `description`, optional `body`/`tutorial` → creation/selection receipt and optional `tutorialProjectId` |
| `updateInstance(input:)` | Name, description, instructions (`body` or `bodyFile`), settings, automations → `InstancePayload`. Omitted fields and the instance ID are preserved. |
| `capture(input:)` | Entry body/description and project/action links → entry plus created records |
| `updateEntry(id:, input:)` | Body/description and link edits → entry plus created records |
| `updateProject(id:, input:)` | Name/body, `endedAt`, relationships, automations → `ProjectPayload` |
| `updateAction(id:, input:)` | Name/body, lifecycle, scheduling, recurrence, delegation → `ActionPayload` |
| `updateOccurrence(input:)` | `templateId` and `original` plus ordinary action edits → materialized/reused `ActionPayload` |
| `createArtifact(input:)`, `updateArtifact(id:, input:)` | Maintained body and attachment operations → `ArtifactPayload` |
| `applyBulkMarkdownEdit(planId:)` | Apply a current preview → changed record and file counts plus ordinary mutation receipts |
| `deleteEntry(id:)`, `deleteProject(id:)`, `deleteAction(id:)`, `deleteArtifact(id:)` | Exact saved ID in the selected instance → `DeleteRecordPayload` with `deleted`, `error`, paged `managedBacklinks`, and `recovery` |
| `runDelegation(id:)` | Immediate saved/projected action execution → retained `AutomationRun`; template IDs require an occurrence |
| `show(input:)` | `ShowInput.handle` or structured view fields → `browserUrl`, `outcome`, `error`. Opens the local browser or returns the public URL over HTTP MCP. |
| `showUrl(input:)` | Same selection as `show` → HTTP URL for the client browser to open |
| `requestCalendarAccess` | Explicit macOS permission request → global Calendar status |

| Item | Behavior |
| --- | --- |
| Selection lifetime | This session only. |
| Select/create failure | Stops later writes. |
| Registration failure after creation | Files survive; recover by selecting their path. |
| Project/action creation | Entry context through capture/updateEntry. |
| Artifact creation | Independent of entries. |
| Projection edit | Materializes without creating an entry. |

### Writes

| Input family | Behavior |
| --- | --- |
| `body` / `bodyFile` | Supply exactly one for `capture`. Omit both on update to preserve the body. Files must be readable regular UTF-8 files with absolute server-local paths. Aside reads the full text before writing. |
| `ref` | Optional on `CaptureInput`, `CreateProjectInput`, `CreateActionInput`, and `CreateArtifactInput`. Names a record for [Markdown links](urls.md#resource-urls) within one top-level mutation field. |
| Ordinary updates | Omit to preserve or supply a value to replace. Nullable fields clear with null. Name, description, and body reject null. An empty body clears the text |
| Webapp link schemes | `settings.webapp.allowedLinkSchemes` replaces the [instance list](configuration.md#instance-settings). `[]` clears, omission preserves, null is rejected. |
| Bulk Markdown replacement | `SearchWhere` selects saved records. Match the record’s `body`. Regex replacements can reuse captures. Front matter and unmatched text are preserved. |
| Guarded deletion | Rechecks incoming references before writing. Backlinks or an incomplete check block deletion. Artifact deletion includes managed attachments. |
| Edit deletion backlinks | Use `previewBulkMarkdownEdit` and `applyBulkMarkdownEdit` for saved record bodies, and typed updates for metadata and instance instructions. |
| Entry project/action links | `set` and `add` accept lists of links with either `id` or `create`. `remove` takes bare IDs. |
| Entry tag order | Capture and `set` save links in input order. `add` appends new links in input order and leaves existing tags in place. |
| Duplicate IDs | Entry tags and outgoing project links reject repeated IDs on creation and edit. |
| Related projects | `set` and `upsert` take `projectId` and `description` per link. `remove` takes bare IDs. |
| Automations | `set` or `patch`/`upsert`/`remove`; patches preserve omitted nested fields and allow explicit clearing |
| Automation `resultProjectIds` | Distinct project IDs for [timeline results](../design/planning.md#timeline-results). A patch replaces the list, preserves it on omission, or disables capture with `[]` or `null`. |
| Recurrence | Exactly one of `append`, `setEnd`, or `remove`, selecting exact authored start/zone; final removal retains dormant `[]` |
| Execution | `execution` takes `command` with optional `args`, or `model` with `instructionArtifact` (`id` or `create` via `ArtifactLinkInput`). Delegation accepts only the model form. |
| Attachments | Use an absolute file path in `source` and an optional `filename`. `upsertAttachments` adds or replaces by exact name. `removeAttachments` removes names. Reject conflicting destinations and dangling references |

| Item | Behavior |
| --- | --- |
| Collection replacement | `set` is exclusive with patch operations; `set: []` replaces with no items. |
| Tag, related project and automation edits | Empty or null containers and empty incremental commands preserve the collection. |
| Recurrence history edits | Cannot expose new unsaved past occurrences. |
| Saved-record identity | Preserved by writes. |
| `BACKLOG` | Clears schedule/resolution. |
| `SCHEDULED` | Requires schedule. |
| Template status | Remains unresolved. |

### Execution and Calendar inspection

| Item | Behavior |
| --- | --- |
| `Instance.execution` | Configuration `filePath`, effective `cwd`, `models(refresh:)`. |
| New model value | Validate against defining instance catalog. |
| Saved unavailable model | Remains readable. |
| `refresh: true` | Explicit vendor rediscovery. |
| `Automation` | Declaration URL in `handle`, definition in `execution` (`command` or `model` with `instructionArtifact`), observations in `nextRunAt` and `running`, retained executions in `runs`. |
| `Instance.automationRuns`, `Project.automationRuns` | Retained runs for that owner, including removed declarations. |
| `Action.delegationRuns` | Survives clearing the declaration. Templates include all occurrence runs. |
| `AutomationRun` | Run URL in `handle`, status, `scheduledFor`, `startedAt`, `finishedAt`, model, `launchedPrompt` (exact prompt with inline instructions), command, output paths, `completionError`, timeline `resultEntryId` and `resultError`. |
| `output(stream:, offset:, limit:)` | UTF-8 byte pages; continue while `nextOffset < totalBytes`. |
| Run status | `RUNNING`, `SUCCEEDED`, `FAILED`, `TIMED_OUT`, `CANCELLED`, `UNOBSERVED`. |
| Inspection effects | Never dispatches work. |
| `systemInfo.calendar` | `authorization`, calendars, and diagnostics including `CalendarDiagnostic.authorization`. No permission request or event access. |
| `Instance.calendarSync` | `syncStates`, `failures`, `issues`, imported `changes`. Each uses `actionId`. Available even when the helper fails. |
| Local save | Does not confirm Calendar event; inspect pending/failed observations. |
| `Instance.validation` | `passed`, `dataChecksRun`, detailed checks. `ValidationCheck` and `SystemCheck` expose `label`. |

## Responses and failures

| Response extension | Meaning |
| --- | --- |
| `diagnostics` | Observed issues and recovery |
| `complete` | False for GraphQL errors or diagnostics, including model warnings. Check mutation outcomes separately. |
| `mutations` | Each receipt gives `operation`, `error`, `changes`, optional notices, and `responseKey` when an alias changes the response name. |
| `defaultProjectionRanges` | Implicit recurrence expansion bounds |

| Item | Behavior |
| --- | --- |
| Success | Mutation payload `error: null`. |
| Blocked deletion | Payload returns `deleted: false`. The blocker also appears in `extensions.mutations` with empty `changes` and signals failure to MCP and CLI callers. |
| Partial failure | Saved objects retained; incomplete steps explained. |
| Confirmed effects | `extensions.mutations[].changes` retains saved effects even when payload fields are omitted or readback fails. |
| Write ordering | Serial; later failure does not roll back earlier effects. |
| Partial/lost response | Read back; retry only unapplied requested work. Creates have no idempotency key. |
| Budget exhaustion | Abort without partial data; retain confirmed mutation receipts. |
| Limits | [Query limits](configuration.md#query-limits) also apply to introspection. |

## Query collection

```graphql
query Workspace {
  instances { id name path }
  activeInstance { id body }
  systemInfo { calendar { authorization } search { semantic { available reason recovery } } }
}
```

```graphql
query ProjectReview($id: ID!) {
  project(id: $id) {
    id name body
    actions(where: {status: [BACKLOG, SCHEDULED]}, limit: 20) {
      nodes { id name scheduled deadline } offset count totalCount
    }
    entries(limit: 3) { nodes { relationships entry { id description body } } totalCount }
  }
}
```

```graphql
query PlannedWork($from: Date!, $to: Date!) {
  actions(where: {recurrenceExists: false, scheduledFrom: $from, scheduledTo: $to},
          orderBy: SCHEDULED_ASC, limit: 20) {
    nodes { id name status scheduled occurrence { original projected template { id } } }
    offset count totalCount
  }
}
```

```graphql
query Recall($need: String!) {
  search(rankBy: {semantic: $need}, limit: 10) {
    totalCount model indexedChunks
    nodes { handle snippet score record { body ... on Project { name } } }
  }
}
```

```graphql
mutation Capture($bodyFile: String!, $description: String!) {
  capture(input: {bodyFile: $bodyFile, description: $description}) {
    entry { id } error
  }
}
```

### Webpage queries

| Item | Behavior |
| --- | --- |
| Endpoint | `POST /-/api/instances/<address>/graphql`. |
| Request | `{query, variables?, operationName?}`. |
| Scope | Read-only, instance chosen by URL; remote authentication belongs to deployment. |
| Allowed roots | `entry`, `entries`, `project`, `projects`, `action`, `actions`, `artifact`, `artifacts`, `search`. |
| Excluded operations | Mutations, instance discovery, introspection except `__typename`, automation/runtime, model discovery, geocoding. |
| Nested objects | Records, references, attachments, recurrence, search results. |
| Limits | [Configuration](configuration.md#query-limits). |
| SDK bootstrap | Aside installs `window.aside` before indexed HTML preview scripts; startup JS/CSS inline. |
| SDK call | `aside.query(query, variables?, {operationName}?)`. |
| Resources | `aside.resource(reference)` → Blob, up to 16 MiB; parent performs protected reads. |
| Resource references | `./filename` in the source artifact, or `aside:/artifact/<id>/<filename>` for an indexed attachment in the selected instance. |
| Media | Use Blob URLs; release when replaced. Direct protected resource URLs are outside the authoring contract. |
| Lifetime | Preview replacement/navigation or instance switch revokes the bridge and cancels pending work. |
| GraphQL errors | Resolve with response. |
| Transport/input/timeout errors | Reject promise. |
| Standalone HTML / external iframe | No SDK capability. |
| Trust | [Browser boundary](../design/interfaces.md#browser-boundary). |
