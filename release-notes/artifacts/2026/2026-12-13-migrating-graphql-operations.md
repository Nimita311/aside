---
name: Migrating GraphQL operations
created: 2026-12-13T22:04
---

Check GraphQL documents and variables in saved timeline queries, HTML dashboards and API clients.

## Read related records

In a project or action query, replace `entries { nodes { id } }` with a selection through `entry`. This query shows whether each entry tags the project, mentions it or does both.

```graphql
query RehearsalEntries($id: ID!) {
  project(id: $id) {
    entries {
      nodes { entry { id } relationships }
    }
  }
}
```

The root `entries` query still returns entry nodes directly. In the other direction, use `projects { nodes { project { id } } }` and `actions { nodes { action { id } } }` on an entry. Both fields now include mentions.

To keep tag-only results, pass `relationship: TAGGED` to `Entry.projects` or `Entry.actions`. Apply the same restriction inside `EntryWhere.projects` and `EntryWhere.actions` filters. For example, `where: { projects: { relationship: TAGGED, some: {} } }` matches entries tagged with at least one project.

## Update inputs and variables

| Input | Previous field | New field |
| --- | --- | --- |
| `RelatedProjectInput` | `project` | `projectId` |
| `UpdateOccurrenceInput` | `template` | `templateId` |
| `CreateAutomationInput` | `run` | `execution` |
| `DelegationInput` | `run` | `execution` |
| `AgentRunInput` | `prompt` | `instructionArtifact` |

Update keys in variable values as well as inline inputs. If a variable supplies one of these filters, change its declared type too. For example, pass `["OPEN"]` for a list of project statuses.

| Filter | Before | After |
| --- | --- | --- |
| `ProjectWhere.status` | `ProjectStatus` | `[ProjectStatus!]` |
| `EntryWhere.projects` | `ProjectRelationFilter` | `EntryProjectRelationshipFilter` |
| `EntryWhere.actions` | `ActionRelationFilter` | `EntryActionRelationshipFilter` |
| `ProjectWhere.entries` | `EntryRelationFilter` | `EntryRelationshipFilter` |
| `ActionWhere.entries` | `EntryRelationFilter` | `EntryRelationshipFilter` |
| `ProjectWhere.relatedProjects` | `ProjectRelationFilter` | `RelatedProjectFilter` |

## Verify the result

Run the queries on a copy of the instance, reopen saved timelines and compare the returned IDs with the records you expect. Test mutations on the copy and check the saved records and mutation receipts for the intended changes.
