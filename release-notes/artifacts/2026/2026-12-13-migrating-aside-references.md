---
name: Migrating Aside references
created: 2026-12-13T22:04
---

Pause writes, back up the instance and make the edits on a copy first. Old hash references no longer open their targets or create backlinks.

## Find references

From the instance directory, use ripgrep to list likely matches, including URL-encoded references in bookmarks.

```sh
rg -ni --no-ignore '(#|%23)(entry|project|action|artifact|date|location)(/|%2f)' .
```

Review each match. Keep literal examples, escaped text and fragments of external URLs unchanged. Check scripts and bookmarks stored outside the instance separately.

## Update links and settings

For ordinary Aside links, replace the leading `#` with `aside:/`. Keep the Markdown label and the rest of the destination. Check record bodies, index descriptions, sidebar pins, action locations and calls to `aside.resource()`.

| Use | Before | After |
| --- | --- | --- |
| Project link | `#project/2026-10-05-cast` | `aside:/project/2026-10-05-cast` |
| Date | `#date/2026-10-05` | `aside:/date/2026-10-05` |
| `run.prompt` | `"#artifact/2026-10-05-cues"` | `"2026-10-05-cues"` |

In automation and delegation YAML, `run.prompt` takes only the artifact ID. Check that the artifact has a nonblank body or an empty body with a single UTF-8 text attachment. The complete prompt, including launch context, must fit within 1 MiB.

- **Attachments** Encode reserved characters in the filename once. For example, `cue#2?.pdf` becomes `cue%232%3F.pdf` in the URL.
- **Recurring actions** Change `#action/~<template>@<original>` to `aside:/action/<template>/occurrence/<original>`. Keep the original slot even if the action moved.
- **Bookmarks** Decode the `source` and `range` values, update the embedded links, then URL-encode the values again.

## Verify the copy

Repeat the search and review any remaining matches. Old links can look like ordinary text, so validation alone can miss them. Then validate the copy with the new CLI.

```sh
aside instance validate --dir .
```

Resolve any errors, review the diff and open a converted link and a sidebar pin. Check that each job points to the intended instructions. Apply the reviewed edits to the original instance and validate it before resuming writes.
