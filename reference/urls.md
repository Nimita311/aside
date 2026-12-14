# URL shapes

Sources: [resource URLs](../cli/src/core/resource-url.ts) · [browser routes](../webapp/src/route.ts) · [CLI targets](../cli/src/commands/show-target.ts) · [HTTP paths](../cli/src/web/server.ts) · [default origin](configuration.md#environment-and-platform).

## Resource URLs

| Form | Instance |
| --- | --- |
| `aside:/…` | Source document's instance. CLI and API callers supply selection context. |
| `aside://<instance-id>/…` | Registered instance named by its durable manifest ID. Resolve ambiguous IDs explicitly. |
| HTTP(S) link | Deployment and browser address; preserves the current view. |

| Path | Resource |
| --- | --- |
| `/` | Instance |
| `/entry/<created>` | Entry |
| `/project/<id>` | Project |
| `/action/<id>` | Action, including templates and saved occurrences |
| `/action/<template-id>/occurrence/<original>` | Exact recurrence slot, resolving a saved occurrence first |
| `/artifact/<id>` | Artifact's primary content |
| `/artifact/<id>/<filename>` | Exact attachment |
| `/<record-path>/region/<id>` | Named Markdown region of an entry, project, action (including an occurrence), or artifact |
| `/asset/<path>` | Supporting file by instance-root-relative path |
| `/automation/<name>` | Instance-owned declaration |
| `/project/<id>/automation/<name>` | Project-owned declaration |
| `/action/<id>/delegation` | Action-owned declaration |
| `/action/<template-id>/occurrence/<original>/delegation` | Delegation for an exact recurrence slot |
| `/automation-run/<id>` | Retained execution |

| Item | Behavior |
| --- | --- |
| Markdown | Use a bare URL or `[Label](aside:/…)`. Code remains literal. |
| [Mutation-local links](graphql.md#writes) | `aside:/ref/<name>` with optional `/region/<id>` or artifact `/<filename>`. Resolved to source-relative URLs before saving. |
| Attachments | Encode the exact filename as one path segment. `design (final).png` → `aside:/artifact/<id>/design%20%28final%29.png`. |
| Occurrence `original` | Date, floating wall time, or normalized UTC instant from [occurrence metadata](frontmatter.md#recurrence). |
| Automation names | Exact within each owner. Opening views or inspecting runs does not dispatch work. |
| Sections | Append `#heading-slug` for a heading in the target Markdown. |
| Regions | `[Status](aside:/project/release/region/status)` opens the source at the declaration. |
| Live embeds | `![Status](aside:/project/release/region/status)` in its own paragraph. Inline, nested, and other-instance uses link to the source. |
| Typed API fields | Use bare IDs. |

## Instance addresses

| Item | Behavior |
| --- | --- |
| `/<address>/…` | One exact instance directory. |
| Unique independent instance / primary | Bare manifest ID. |
| Linked worktree | `<id>~<hash>`. |
| Independent duplicate-ID groups | All suffixed; ambiguous bare address unavailable. |
| Hash | First 16 hexadecimal SHA-256 characters of canonical directory. |
| Suffixed alias | Accepted for every instance; collisions fail without arbitrary selection. |
| Moved directory | Suffix changes; durable ID stays fixed. |
| Alias resolution | Canonicalize visible address; preserve view. |
| Data/control requests | Retain exact directory alias; another copy cannot redirect open tab. |
| Global resources | `/-/`. |

## Browser routes

Paths below are relative to `/<address>/`, except the chooser `/`.

| Shape | Destination |
| --- | --- |
| `/` | Global instance chooser |
| Empty | Default entry flow |
| `<entry-id>` | Jump within the default flow |
| `project/<id>` / `action/<id>` | Entry flow focused on that entity |
| `project/<id>/<entry-id>` / `action/<id>/<entry-id>` | Entry jump in the focused flow |
| `project/<id>/detail` / `action/<id>/detail` | Complete record page |
| `detail` | Instance record page (Overview) |
| `entry/<entry-id>` | Single-entry route |
| `artifact/<id>[/<filename>]` | Artifact or exact attachment reader |
| `asset/<path>` | Instance-root-relative supporting file |
| `automation/<name>` / `project/<id>/automation/<name>` | Automation declaration reader |
| `action/<id>/delegation` / `automation-run/<id>` | Delegation or retained run reader |
| `action/<template-id>/occurrence/<original>[/delegation]` | Exact occurrence or its delegation reader |
| `project/<id>/artifact/<artifact-id>[/<filename>]` | Content page retaining project-flow return context; actions use the same shape |
| `project/<id>/asset/<path>` | Supporting file with project-flow return context; actions use the same shape |
| `date/<start>[/<end>]` | Calendar target, optionally under a project/action prefix |

| Item | Behavior |
| --- | --- |
| Entry ID | Timestamp, distinct from named record IDs. |
| Unknown route | Default flow. |
| Native action timeline | No implemented route. |

| Query parameter | Value |
| --- | --- |
| `source` | Exact indexed artifact attachment URL containing an entry query definition |
| `search` | One trimmed case-insensitive literal entry phrase |
| `range` | Full `aside:/date/<start>/<end>` interval |
| `order` | `CREATED_ASC` or `CREATED_DESC` override |

| Item | Behavior |
| --- | --- |
| Flow conditions | Source, focus, phrase, range compose before pagination. |
| Content navigation | Retains originating flow as return context. |
| Lookup drafts | Not URL state. |
| Back/Forward | Also restore reading anchors from history state. |
| IDs / filenames | One UTF-8 percent-encoded segment; timestamps retain `:`. |
| Asset paths | Encode each segment; preserve `/` separators. |
| Markdown sections | Append `#heading-slug` after the route and query, e.g. `asset/assets/guide.md#setup`. Duplicate headings use `-1`, `-2`, … |
| Region focus | The browser opens the owning record at `#region/<id>`, independently of heading slugs. |
| Parameters | Normal query encoding. |

## Aside URLs and show

| Item | Behavior |
| --- | --- |
| Project/action URL | Detail reader by default. `view=timeline` opens the focused timeline. |
| Entry URL | Jump to entry by default. `view=detail` opens the single-entry reader. |
| Instance URL | Timeline by default. `view=detail` opens Overview. |
| URL query parameters | `view`, `source`, `search`, `range`, `order`. Each can occur once. |
| Full browsing bookmark | Use browser URL; CLI acceptance is narrower. |
| Pins | May store canonical Aside timeline targets. |
| `ShowInput.handle` | Source-relative Aside URL in the selected instance. May be combined with `timelineSourceUrl` and `contains`. |
| `ShowInput` timeline | Optional query attachment `timelineSourceUrl` and literal phrase `contains`. |
| Entity focus | At most one of `projectId` and `actionId`. |
| Content target | At most one of `entryId`, `assetPath`, `artifactId`, and `detail`. |
| `filename` | Requires `artifactId`. |
| `detail` | Requires matching project/action focus. |
| Empty input | Selected instance timeline. |
| `show` | Local CLI/stdio opens the host browser. HTTP MCP returns `browserUrl` with outcome `RETURNED`. |
| `showUrl` | Return HTTP URL for the client browser to open. |
| HTTP URL | Localhost fallback for CLI/stdio; HTTP requests use forwarded origin or Host. |
| CLI `show --url` | Print URL without opening a browser. |

## Date URLs

| Item | Behavior |
| --- | --- |
| Shape | `aside:/date/<value>` or `aside:/date/<start>/<end>`. |
| Values | Complete Gregorian date, floating time, offset/UTC timestamp, bracketed IANA zone. |
| Precision | Years 0001–9999; minute/second clocks; up to 3 fractional digits. |
| Intervals | Ordered endpoints of the same date/floating/resolved category. |
| Date example | `aside:/date/2026-10-15`. |
| Named-zone example | `aside:/date/2026-10-15T09:30%5BAsia%2FTokyo%5D`. |
| Offset example | `aside:/date/2026-10-15T09:30:00-07:00`. |
| Interval example | `aside:/date/2026-10-15/2026-10-18`. |
| Zone slashes | Within brackets, part of zone name. |
| Unsupported | `-00:00`, reduced dates, durations, repeating intervals. |
| Zone resolution | Offsets must agree; repeated clocks use first instant; gaps without valid instant remain literal. |
| Date/floating display | Authored fields. |
| Resolved display | Browser timezone. |
| Copy | Original URL, precision, offset, zone. |
| Navigation context | Preserve source/focus/search; periods apply independent range. |
| Date-only jump | Latest eligible entry on that day. |
| Timed jump | At or before the clock. |
| Missing history | Explicit recovery; no silent flow change. |
| Scheduling effects | None. |

## Location URLs

| Item | Behavior |
| --- | --- |
| Shape | `aside:/location/?geo=<coordinates>&postal=<components>`. |
| Required fields | `geo`, `postal`, or both; each at most once. |
| Geo | WGS-84 latitude/longitude within ±90/±180; optional altitude. |
| Geo qualifiers | `;crs=wgs84`; nonnegative `;u=` uncertainty in meters. |
| Postal | Slash-separated UTF-8 percent-encoded components; trailing slash allowed. |
| Postal escaping | `%2F` is a slash within one component; `+` stays plus. |

```text
aside:/location/?geo=51.5034,-0.1276&postal=10%20Downing%20Street/London/
```

| Item | Behavior |
| --- | --- |
| Labels | Presentation only. |
| Geo / postal-only | Open saved point in Apple Maps / inert inline reference. |
| Copy / malformed values | Preserve authored URLs and labels. Malformed values remain literal. |
| Action `location` | One bare URL, quoted in YAML. |
| Geocoding | Explicit [GraphQL query](graphql.md#root-queries); never automatic during writes/rendering. |

## Calendar markers

| Item | Behavior |
| --- | --- |
| Ordinary event | `aside://<instance-id>/action/<encoded-id>`. |
| Lifecycle suffix | Optional `/done`, `/cancelled`, `/backlog`; aliases normalize to these. |
| Showing marker | Locate action without changing it. |
| Native recurrence | `aside://<instance-id>/series/<template>/<anchor-key>[/state]`. |
| Instance identity | Durable manifest ID; never browser directory suffix. |

## HTTP endpoints

| Public surface | Contract |
| --- | --- |
| `/mcp` | Streamable HTTP MCP; independent selections; `Mcp-Session-Id` identifies protocol state; DELETE ends the session; capacity pressure evicts least recently used idle sessions (404 on reuse). |
| `POST /-/api/instances/<address>/graphql` | Read-only [webpage queries](graphql.md#webpage-queries); `Content-Type: application/json`. |
| Local access | Loopback only; no Aside authentication. |
| Remote access | Deployment provides TLS and authentication for every route; [proxy contract](../design/hosting.md#proxy-contract). |
| Origin checks | Backend Host must be loopback; supplied Origin must match forwarded scheme/host or direct HTTP Host. |
| Internal routes | Webapp REST and asset paths are implementation details, not integration interfaces. |

### Webpage embeds

| Item | Behavior |
| --- | --- |
| Markdown syntax | `<iframe src="…" title="…" height="600"></iframe>`. |
| Targets | HTTP(S), relative instance path, or an Aside URL resolving to an indexed attachment, including an artifact's primary attachment. |
| Rejected targets | Invalid, credential-bearing, protocol-relative external URLs. |
| Frame policy | `sandbox="allow-scripts"`, no referrer, lazy loading. |
| Height | 70vh default; numeric 100–2000px; full-page HTML fills viewport. |
| External framing | Destination must permit framing. |
| Artifact SDK | Parent-fetched `srcdoc` bootstrap; queries and resources only for indexed HTML artifacts. |
| Direct HTML/SVG | File responses also carry sandbox CSP. |
