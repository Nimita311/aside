---
name: aside
description: Find context, capture conversations, plan work, and maintain projects, actions, artifacts, and scheduled work in Aside through GraphQL MCP.
---

# Aside

Aside turns conversations into plain text records for recall, planning, and delivery.

## Records

| Record | Purpose | Markdown URL |
| --- | --- | --- |
| Entry | Time-bound context; chronological history. | `aside:/entry/id` |
| Project | A theme with current, durable facts. | `aside:/project/id` |
| Action | Work: deadlines express urgency; schedules commit time. | `aside:/action/id` |
| Artifact | Independent content maintained in place. | `aside:/artifact/id` |

Typed record ID inputs use bare IDs. URLs in prose resolve in the source instance.
Use `aside://<instance-id>/…` to name a target in another instance.

## Relationships

| Relationship | Source |
| --- | --- |
| Entry ↔ Project / Action | Entry tags or mentions in entry content. Only tags establish membership. |
| Project — Action | Shared entry tags; recurring occurrences also inherit their template's projects. |
| Project — Project | Authored directional links. |
| Any record — Artifact | Inline references to the artifact or its attachments. |

Relationships are many-to-many. Use metadata for entry tags and links in prose
for cross-references.

## Start

Read the guide for the current task; `resources/list` exposes the same choices.

| Task | Guide |
| --- | --- |
| Find, capture, or edit records and files; open browsing views | [Records](aside://docs/records) |
| Review priorities; schedule, resolve, or repeat work; check Calendar | [Planning](aside://docs/planning) |
| Run scripts or agents on a schedule | [Automation](aside://docs/automate) |
| Choose/create an instance; configure its settings or startup | [Setup](aside://docs/setup) |
| Answer questions about Aside's design | [About](aside://docs/about) |

Use `query` and `mutate` for operations. Inspect needed types through targeted
`query` introspection or read the [full schema](aside://graphql/schema).
Either route suffices; guides and introspection need no instance selection.

Use `Query.search` to search saved entities together. Its `where` groups reuse
the existing entity filters, including explicit `regex` patterns. Top-level
`rankBy.semantic` takes natural language and orders eligible records by meaning;
it requires the local embedding model and never falls back to regex. Ranking
does not change filter membership or counts. Read the Records guide for examples.
Use `Query.systemInfo` for system status without selecting an instance.
Its `search.semantic` field checks semantic-search prerequisites. If semantic ranking is unavailable, explain its reason and recovery;
the check does not install software, start Ollama, or download models.

Use `Mutation.show` to open a view in the host default browser for local CLI/stdio,
or `Mutation.showUrl` to get its HTTP URL for a chosen browser. HTTP MCP returns
public URLs for the client to open and never opens the host browser. See the
Records guide for examples.

For record work, check `Query.activeInstance`. Discover alternatives with
`Query.instances` and select with `Mutation.selectInstance` as needed. Read
`Instance.body` when entering an instance and apply its instructions only there.
