---
name: MCP bulk edit preview
created: 2026-11-29T22:04
---

## Query

The MCP `query` tool received this GraphQL document with `$instancePath` set to the example instance’s path. The rehearsal plans contained two matches for “Studio A”.

```graphql
query RehearsalPreview($instancePath: String!) {
  previewBulkMarkdownEdit(input: {
    instancePath: $instancePath
    select: { projects: {}, actions: {} }
    find: { literal: "Studio A" }
    replacement: "Studio B"
  }) {
    affectedRecords
    blockers
    changes {
      nodes { before after }
    }
  }
}
```

## MCP result

The tool returned this JSON in `structuredContent`. The empty `blockers` list means the preview found no obstacles. The empty `mutations` list reflects that this was a read-only query.

```json
{
  "data": {
    "previewBulkMarkdownEdit": {
      "affectedRecords": 2,
      "blockers": [],
      "changes": {
        "nodes": [
          {
            "before": "Meet in Studio A at six.",
            "after": "Meet in Studio B at six."
          },
          {
            "before": "Book a piano for Studio A.",
            "after": "Book a piano for Studio B."
          }
        ]
      }
    }
  },
  "extensions": {
    "diagnostics": [],
    "complete": true,
    "mutations": [],
    "defaultProjectionRanges": []
  }
}
```
