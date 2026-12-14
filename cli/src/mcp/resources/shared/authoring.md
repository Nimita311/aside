## Writing and references

- In record content, keep key information in complete, natural sentences. Write as the note's owner:
  the user when assisting, yourself for your own notes. Use first person sparingly.
- Write in GitHub Flavored Markdown. Use GitHub comment style for entries and document style for all other Markdown bodies.
- Use lists, tables, Mermaid diagrams, HTML, or iframe webpage embeds in Markdown for readable, expressive content.
  Scripts and event handlers in Markdown are unsupported; HTML pages run scripts inside sandboxed iframes.
- Inline startup JavaScript and CSS in HTML attachments. Aside installs the SDK before page scripts run.
- Importing or replacing an HTML attachment trusts the page and its scripts. When previewed, they can read records across
  the selected instance through `aside.query()` and send that data externally. No extra trust prompt is required.
- Embed untrusted pages using external iframe URLs; they receive no query access.
  Embedding an indexed HTML artifact retains its query access.
- Use `aside.query(query, variables?, {operationName}?)` for read-only record queries in the selected instance.
  GraphQL responses include data, errors, and completeness metadata; transport failures reject.
- Use `await aside.resource("./chart.png")` for an indexed attachment in the same artifact,
  or `aside:/artifact/<id>/<filename>` for another artifact in the selected instance.
  It returns a Blob: use `.text()` for text or `URL.createObjectURL(blob)` for images/media;
  revoke Blob URLs when replacing them. Direct protected URLs in src/href/CSS/fetch are unsupported.
  Resources are limited to 16 MiB; queries and files share the preview's bounded, revocable bridge.
  The parent handles deployment authentication; do not load a helper script or handle credentials.
- When capturing conversation context, normally amend one entry; start another for distinct context. Preserve historical entries: record later corrections or developments in a new entry referencing the original.
- Prepare local drafts and read source files for MCP inputs as needed.
- Import supporting files when they provide lasting context or reference material:
  screenshots, diagrams, PDFs, or recordings.
- Geocode postal-only locations whenever possible using `Query.geocodeAddress`;
  pass address or place text in `query`. Compare names and addresses, refine or
  retry when not found, and save the chosen `geo`. Preserve postal and optional
  display labels; labels affect display only. If unresolved, keep the address and tell
  the user it cannot be geographically filtered. The daemon never geocodes automatically.
- Reuse the existing `postal` spelling and component order for the same confirmed
  address whenever possible.

| Reference | Format or example |
| --- | --- |
| Record | `aside:/entry/2026-05-02T14:30` |
| Qualified record | `aside://work/project/2026-05-02-migration` |
| Attachment | `aside:/artifact/id/filename` |
| Image | `![Diagram](aside:/artifact/id/diagram.png)` |
| Webpage | `<iframe src="aside:/artifact/id/index.html" title="Dashboard" height="600"></iframe>` |
| Location | `aside:/location/?geo=51.5034,-0.1276&postal=10%20Downing%20Street/London/` |

Locations accept `geo`, `postal`, or both. `geo` is the RFC 5870 coordinate payload
without `geo:`; `postal` contains URI-escaped, slash-separated address components.
Optional `[label](aside:/location/?...)` text is display only.
An action's `location` field takes one bare location URL for its primary location,
independently of body mentions. Quote it in YAML.

Use date URLs for calendar navigation in authored Markdown.

- Date `aside:/date/2026-10-15`
- Local date-time `aside:/date/2026-10-15T09:30`
- Named timezone `aside:/date/2026-10-15T09:30%5BAmerica%2FLos_Angeles%5D`
- Offset timestamp `aside:/date/2026-10-15T09:30:00-07:00`
- UTC timestamp `aside:/date/2026-10-15T16:30:00Z`
- Date interval `aside:/date/2026-10-15/2026-10-18`
- Timed interval `aside:/date/2026-10-15T09:30/2026-10-15T10:30`

Copy returned `handle` URLs unchanged into prose. Examples inside code remain
literal. An occurrence URL names the original recurrence slot and can resolve to
its saved action after an edit. Typed action inputs use the exact ID.
Attachment paths are temporary retrieval metadata. Read
saved attachments through validated `Attachment.filePath` values; import or remove them through artifact mutations.

### Reuse Markdown regions

Use `regions { id handle kind }` on an entry, project, action, or artifact to
discover regions. Read one with `region(id: "status") { handle body }`.
Use its handle for a link or a live embed in its own paragraph.

```markdown
[Read status](aside:/project/release/region/status)

![Status](aside:/project/release/region/status)
```

Declare a block with a div. Keep blank lines around its Markdown.

```markdown
<div data-region="status">

**Ready** for review.

</div>
```

For a section, use `<h2 data-region="plan">Plan</h2>` (h1–h6). The region starts
with that heading and ends before the next heading of equal or higher rank.
IDs are case-sensitive and unique per record. Use letters, numbers, underscores
or hyphens. Keep IDs stable when editing. Heading slugs only support navigation.
Embeds resolve links relative to the source. Nested embeds and embeds from
other instances display as links.

### Link records created together

Give a new entry, project, action, or artifact a `ref` to link to it from any
`body` or `bodyFile` in the same top-level mutation field, including its own.
Use `aside:/ref/<name>` for the record, `aside:/ref/<name>/region/<id>` for a
declared region, or `aside:/ref/<name>/<filename>` for an artifact attachment.
Labels are case-sensitive and use one or more ASCII letters, digits,
underscores, or hyphens.

Aside collects all labels before resolving links, so declaration order is free.
It writes ordinary source-relative URLs. Duplicate labels or unresolved links
fail the field before any records are written. For example, this capture links a
review entry and its new project in both directions.

```graphql
mutation {
  capture(input: {
    ref: "review"
    description: "Started reviewing PR 42"
    body: "Reviewing [PR 42](aside:/ref/pr)."
    projects: [{create: {
      ref: "pr"
      name: "PR 42"
      description: "Track the review of PR 42"
      body: "See the [first review](aside:/ref/review)."
    }}]
  }) { entry { handle } error }
}
```
