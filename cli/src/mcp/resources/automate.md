# Automate work

Automations run scripts or agents on a schedule. Their declarations belong to
a project or the instance.

## Define the job

| Task | Schema |
| --- | --- |
| Read this project's / instance's declarations | `Project.automations`, `Instance.automations` → `AutomationPage` |
| Edit named project jobs | `Mutation.updateProject`, `UpdateProjectInput.automations` |
| Edit named instance jobs | `Mutation.updateInstance`, `UpdateInstanceInput.automations` |
| Replace all declarations deliberately | `UpdateProjectInput.automations.set`, `UpdateInstanceInput.automations.set` |
| Job options and timing | `CreateAutomationInput`, `UpdateAutomationInput`, `AutomationScheduleInput`, `AutomationSchedulePatchInput` |
| Command or agent execution | Read `Automation.execution`. Write `execution.command` or `execution.model` with `AutomationRunInput` or `AutomationRunPatchInput`. |
| Agent instructions | `ArtifactLinkInput`, `AutomationRunDefinition.instructionArtifact` → `Artifact`, `Artifact.primaryContent`; see [Records](aside://docs/records) |
| Jobs on a new project | `CreateProjectInput.automations` |

- Use `automations.patch` to change selected fields on an existing job. Omitted fields are preserved, including an unavailable saved model. Only explicitly supplied model choices must be selectable. `schedule` and `execution` merge recursively and cannot be null. Null removes optional fields and restores defaults. When switching forms, explicitly null incompatible fields and supply the new required fields.
- Use `automations.upsert` to create or replace a named job's complete definition, or `automations.remove` to remove named jobs. Each name may appear in only one operation. Unrelated declarations are preserved without validation, including malformed jobs.
- Use `automations.set` for deliberate complete replacement, validating every supplied job; `set: []` clears all jobs. It is exclusive with `patch`, `upsert`, and `remove`.
- When asked to set up a job, save its configuration without performing the scheduled task.
- To keep results in the timeline, set `resultProjectIds` to distinct bare project IDs. Aside tags one entry with all listed projects for each failure or nonempty result. It renders successful agent answers as Markdown and attaches literal output as text files. Omit the field on creation or pass `[]` to disable. In a patch, omission preserves the list and `null` clears it.
- For model jobs, set `execution.instructionArtifact` to `{id: "artifact-id"}` or `{create: {...}}` using `ArtifactLinkInput`. Supply a complete `CreateArtifactInput` to save a new artifact inline. On read, the field returns the resolved `Artifact`, or null with diagnostics if it is missing.
- Frontmatter stores the bare artifact ID in `run.prompt`. Omitting `instructionArtifact` in a patch preserves the saved ID.
- At launch Aside includes the fully qualified automation or delegation URL, then the artifact URL and its current primary text verbatim. Use a Markdown body or a single UTF-8 attachment with an empty body. Missing, invalid or blank instructions and prompts over 1 MiB including context fail before the agent starts.
- Write only the user's requested instructions into the artifact. Do not invent reporting or completion requirements.

```graphql
mutation {
  updateInstance(input: {automations: {
    upsert: [{name: "daily-check", schedule: {cron: "0 9 * * *"},
      execution: {command: "./daily-check.sh"}}]
    remove: ["old-check"]
  }}) { instance { automations { nodes { name enabled } } } error }
}
```

Disable an existing job without reading or resubmitting its definition:

```graphql
mutation {
  updateInstance(input: {automations: {
    patch: [{name: "daily-check", enabled: false}]
  }}) { instance { automations { nodes { name enabled } } } error }
}
```

Use a discovered model and an existing instruction artifact:

```graphql
mutation($model: String!) {
  updateInstance(input: {automations: {
    upsert: [{name: "daily-review", schedule: {cron: "0 9 * * *"},
      execution: {model: $model, instructionArtifact: {id: "2026-10-10-review-instructions"}}}]
  }}) { instance { automations { nodes { name execution { instructionArtifact { id name } } } } } error }
}
```

Or create the instruction artifact with the job:

```graphql
mutation($model: String!) {
  updateInstance(input: {automations: {
    upsert: [{name: "daily-review", schedule: {cron: "0 9 * * *"},
      execution: {model: $model, instructionArtifact: {create: {
        name: "Review instructions", description: "Instructions for daily review",
        body: "Review open actions and update their progress."
      }}}}]
  }}) { instance { automations { nodes { name execution { instructionArtifact { id } } } } } error }
}
```

## Choose a model

- Discover with `Instance.execution.models`. Copy `ModelOption.selector` into `execution.model` and inspect `ModelOption.availability`. `ModelOption.vendorModelId` identifies the underlying vendor model when available. Newly supplied choices are validated against the defining instance's catalog; saved selections remain readable when unavailable. Do not reinterpret vendor aliases.
- Prefer a built-in model’s selector directly in `execution.model` when possible. A device that offers that model can run the job without a local alias. Built-in models start fresh unattended sessions using installed authentication and settings.

### Custom execution

To make a custom model command available on this device, give it a name in the
instance-root `.aside`. Preserve unrelated settings.

```yaml
execution:
  models:
    review_agent:
      command: my-agent
      args: [run, --non-interactive]
```

- Custom model names use GraphQL identifier syntax; `CODEX_`, `CLAUDE_`, `__`, `true`, `false`, and `null` are reserved.
- To run jobs that use a local name with a built-in model, set that name’s definition to `{model: <discovered built-in name>}`. The target must be a built-in identifier.
- Custom CLIs receive prompts on stdin followed by EOF and only declared arguments, without a shell.
- Working directory defaults to the instance root; `execution.cwd` redirects it relative to that root. `.aside` resolves again at launch. Read `Instance.execution.cwd` and the expected config `filePath`; refresh `Instance.execution.models(refresh: true)` after setup.

## Inspect execution

- Only future occurrences observed while the daemon watches run: no catch-up, retry, resumption, or waking sleeping computers.
- Closing projects pauses jobs. Disabling/removing jobs drops queued work while active work finishes. Default Git worktree policy, identity conflicts, or unverifiable identities can pause execution; the primary checkout's `.aside` controls `worktreeDetection`.
- `Automation` exposes its declaration, observed `nextRunAt` and `running`, and retained `runs`. Defaults are `enabled: true`, `timeout: "PT30M"`, and `overlap: LATEST`. Invalid saved declarations have null configuration fields and source diagnostics. `nextRunAt`/`running` are null when observations are unavailable; an observed idle job has `running: false`. Inspect response diagnostics for scheduling restrictions and model warnings.
- Copy the declaration's `Automation.handle` or the execution's `AutomationRun.handle` to link to it in prose. Instance-owned jobs use `aside:/automation/<name>`, project-owned jobs use `aside:/project/<id>/automation/<name>`, and retained executions use `aside:/automation-run/<id>`.
- `Instance.automations` contains only instance-owned declarations; `Project.automations` contains only that project's declarations. Use `Automation.runs` for one named job, `Project.automationRuns` for that project's retained runs, and `Instance.automationRuns` for instance-owned runs. Each history stays within its owner and includes retained runs of removed declarations. History contains retained executions rather than every execution ever made. `UNOBSERVED` means a previous daemon left a run unfinished; success reports process exit, not proof that the user's requested task was completed.
- Declaration and history pages use `offset`/`limit` and the collection rules in the server instructions. History filters apply before pagination and order newest `startedAt` first, then ID. `AutomationRunWhere.status` accepts a list: omitted means any status; `[]` matches none. `AutomationRun.name` records the launch name; `automation` resolves its current declaration in the same owner, or null after removal. `AutomationRun.launchedPrompt` preserves the exact prompt for that run, even after the artifact changes.
- `AutomationRun.resultEntryId` identifies the saved timeline entry. Check `resultError` for capture failures independently of process status.
- Use `AutomationRun.output` with `STDOUT` or `STDERR`. Continue from `nextOffset` while `nextOffset < totalBytes`. Output offsets count bytes; active logs may grow. An absent or pruned run returns null; a missing stream is empty. `filePath`, `stdoutLog`, and `stderrLog` locate retained run metadata and output. Inspect errors rather than treating unreadable output as empty.
- Inspection does not execute work manually. Use [Setup](aside://docs/setup) for service startup, login, and registration maintenance; `aside daemon status --json` inspects daemon loading and watching. `aside daemon automations --json` remains a machine-wide CLI inspection route.

```graphql
query {
  activeInstance {
    automations {
      nodes { name enabled nextRunAt running runs(limit: 1) { nodes { id status error } } }
    }
    automationRuns(where: {status: [FAILED, TIMED_OUT]}, limit: 20) {
      totalCount nodes { id name status scheduledFor startedAt finishedAt error }
      offset count
    }
  }
}
```

## Delegate action work

Actions support one `delegation` with `execution: {model, instructionArtifact}` and optional `timeout`.
Use `DelegationInput` on action creation, `updateAction`, or `updateOccurrence`.
Link or create the instruction artifact as for a model job. On update, omit
`delegation` to preserve it, replace the full declaration, or use null to clear it.

Delegation runs at the action's scheduled time. Templates supply it to every
unsaved occurrence, independent of collection ranges. Saved occurrences retain their
own declaration and current timing. Done/cancelled work never dispatches
from scheduling or lifecycle edits. Date-only work starts at local midnight.

Use `runDelegation(id)` through mutate only when immediate execution is requested.
It bypasses timing and returns an `AutomationRun` directly, with `action`
resolving the saved or projected owner, without editing the action. Its first
edit materializes a projection.
A template requires an occurrence ID; concurrent launches for one occurrence are
rejected. A successful exit marks the action done, including after edits,
cancellation, or clearing delegation during the run. Failed or cancelled processes
leave lifecycle unchanged. No separate review status applies.

Read `nextRunAt`, `running`, and `runs` on `Action.delegation`.
`Action.delegationRuns` retains history after clearing the declaration. Templates aggregate occurrence
runs; instance/project automation logs exclude them. `AutomationRun.output` pages
bounded UTF-8 output. `completionError` explains a successful run whose action
could not be completed because it no longer exists or a completion write failed.
Inspect saved effects before retrying an uncertain dispatch; there is no automatic retry.
Dispatch failures emit GraphQL errors. `AutomationRun.error` remains retained
execution failure data. Delegation uses the same `Automation`, `AutomationRun`,
`AutomationRunPage`, and `AutomationRunWhere` types as instance/project automation,
named `delegation`: timestamps, lateness,
model, launched prompt, command/args, PID, exit code/signal, metadata and log paths,
and bounded output paging. `AutomationRun.automation` resolves the current
declaration, which may differ from its launch configuration.
