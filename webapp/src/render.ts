import { mathSyntax } from './markdown-code';
import { Marked, Renderer, type MarkedExtension } from 'marked';
import { alertSyntax, emojiSyntax, footnotes, inlineHtml, jumpToSection, prepareHeadings, renderAlerts, renderHtml } from './markdown';
import DOMPurify from 'dompurify';
import { prepareDiagrams } from './diagrams';
import { prepareWideBlocks } from './wide-content';
import { webpageFrame } from './webpage';
import type { Artifact } from '../../cli/src/core/types';
import { splitFrontMatter } from '../../cli/src/core/markdown';
import { parseRegions } from '../../cli/src/core/regions';
import { registerRegionEmbed, type RegionSource } from './regions';
import { assertWebappAllowedLinkSchemes } from '../../cli/src/core/webapp-config';
import {
  artifactHandle, artifactRecordPath, artifactAttachmentRelativePath, artifactContentFilename, assertArtifactId, assertAttachmentFilename, parseArtifactHandle,
} from '../../cli/src/core/artifact-reference';
import type {
  Entry,
  Project,
  Action,
  Manifest,
  EntityRef,
  AssetLink,
} from '../lib/types';
import { safeDecode, resolveRelativePath, weekFilePath, entityFilePath, assetDisplayName } from '../lib/types';
import { buildRoute, instanceUrl, isInspectionTarget } from './route';
import { bindDisplay, setDisplayText, moveDisplayNode, refreshRevealed } from './display';
import { formatResourceUrl, matchResourceUrls, parseResourceUrl, type ResourceTarget, type ResourceUrl } from '../../cli/src/core/resource-url';
import { entityResourceTarget, resourceName, resourceRoute, resourceView } from './resource-navigation';
import { DATE_URL_PREFIX, dateHandle, dateMentions, parseDateHandle, dateTimeAttribute, localDateStamp, type DateReference } from './date-reference';
import { parseLocationHandle, locationHandle, locationDisplay, locationMentions, type LocationReference } from './location-reference';
import type { HierarchyNode } from './hierarchy';
import { scheduleInstant, wallTimeAt } from '../../cli/src/core/scheduling';
import { ICON_SIZE, actionIconState, artifactIconState, dateIconState, fileIconState, iconMarkup, locationIconState, projectIconState, refIconState, setReferenceIcon, type IconKind } from './entity-icons';
import { relativeDate, timelineWindow, stampInstant, clockInstant, actionMarks, actionStatusPills, projectMarks, projectPills, ago, type OpenActionGroups, type RefStatus, type SummaryPill } from './instance';

import { formatStamp, formatTime, formatDate, formatClock, dateColumns, calendarLabel, type DateTimeFormat } from './date-display';
import type { DateTimePreferences } from './preferences';
import { escapeHtml } from './search';
export { formatStamp, formatTime } from './date-display';
export type { TimeFormat } from './preferences';
// `source` is the clicked tag element — navigation uses it to anchor the
// enclosing entry card in the viewport across the re-render.
type OnTagClick = (ref: EntityRef, source?: HTMLElement) => void;
type OnAssetClick = (path: string, hash?: string) => void;
type ResolveName = (type: EntityRef['type'], id: string) => string;

// Reserve complete date candidates before Markdown can interpret a zone's
// brackets as a reference link. Validate and linkify their resulting prose
// after sanitizing, alongside the other handles. Code and links still lex normally.
const references: MarkedExtension = { extensions: [{
  // Marked decodes numeric entities in text tokens. Preserve literal hashes
  // through the same protection pass used for escapes and authored HTML.
  name: 'literalHash', level: 'inline',
  start: source => source.indexOf('&'),
  tokenizer(source) {
    const match = /^(?:&#(?:0*35(?!\d)|x0*23(?![\da-f]));?|&num;)/i.exec(source);
    if (match) return { type: 'literalHash', raw: match[0] };
  },
  renderer: () => '&#35;',
}, {
  name: 'dateReference', level: 'inline',
  start: source => source.indexOf(DATE_URL_PREFIX),
  tokenizer(source) {
    const match = /^aside:\/date\/[^\s<>(){}"'`]+/.exec(source);
    if (match) return { type: 'dateReference', raw: match[0] };
  },
  renderer: token => escapeHtml(token.raw),
}, {
  name: 'locationReference', level: 'inline',
  start: source => source.indexOf('aside:/location/'),
  tokenizer(source) {
    const match = /^aside:\/location\/[^\s<>()[\]{}"'`]+/.exec(source);
    if (match) return { type: 'locationReference', raw: match[0] };
  },
  renderer: token => {
    const escaped = escapeHtml(token.raw);
    return locationMentions(token.raw).length ? escaped : `<span class="literal-reference">${escaped}</span>`;
  },
}] };
const markdownExtensions = [references, alertSyntax, inlineHtml, emojiSyntax, mathSyntax];
const markdownParser = new Marked(...markdownExtensions);

export interface RenderOptions extends DateTimePreferences {
  // The rendering moment — the stamp the status pills and updated lines read
  // their relative dates against.
  now: string;
  nowDate: Date;
  liveDurationMs?: number;
  expandProjects: boolean;
  expandActions: boolean;
  // The selected entity scope is highlighted without changing reference text.
  activeFilter: EntityRef | null;
  allowedLinkSchemes?: readonly string[];
  // Context Essentials supplies identity and summary facts for embedded records.
  omitContextHeader?: boolean;
  resolveName: ResolveName;
  onTagClick: OnTagClick;
  onAssetClick: OnAssetClick;
  markdownHref?: string;
  onSectionClick?: (url: string) => void;
  onArtifactClick?: (id: string, filename?: string) => void;
  resolveArtifactName?: (id: string) => string;
  // The artifact record when it is at hand, for the icon of what it opens.
  resolveArtifact?: (id: string) => Artifact | undefined;
  resolveRegionSource?: (target: ResourceTarget) => RegionSource | undefined;
  artifactHref?: (id: string, filename?: string) => string;
  resourceHref?: (reference: ResourceUrl) => string;
  resourceFileUrl?: (reference: ResourceUrl) => string | null;
  sameResourceInstance?: (instance: string) => boolean;
  onResourceClick?: (reference: ResourceUrl) => void;
  artifactFileUrl?: (id: string, filename?: string) => string | null;
  assetFileUrl?: (path: string) => string | null;
  onMediaError?: (path: string, error: Error, media: HTMLElement) => void;
  onWebpageReady?: (frame: HTMLIFrameElement) => void;
  // The gutter time was clicked — scroll its entry to the top and deep-link it.
  onEntryTimeClick: (entryId: string) => void;
  onDateClick?: (ref: DateReference) => void;
  // Route -> instance-scoped href, for native deep links.
  routeHref: (route: string) => string;
  // Lifecycle marks lookup for reference chips — empty for entries and for
  // ids not (yet) in the store's caches. An open action can carry two marks
  // (a due/overdue one and a backlog/slipped one); every other ref at most
  // one.
  refMarks: (type: 'project' | 'action' | 'entry', id: string) => RefStatus[];
}

function isActiveRef(opts: RenderOptions, type: string, id: string): boolean {
  return opts.activeFilter !== null && opts.activeFilter.type === type && opts.activeFilter.id === id;
}

// The links shown with an entry's detail — its tagged projects and actions
// and the assets its content links.
export interface EntityRelations {
  projects?: string[];
  actions?: string[];
  assets?: AssetLink[];
}

type IconType = 'instance' | 'entry' | 'project' | 'action' | 'artifact' | 'asset';
const iconKind = (type: IconType): IconKind => type === 'artifact' || type === 'asset' ? 'content' : type;
const REFERENCE_ICON_SIZE = { inline: 12, row: 14, title: 20 } as const;

// An entity's icon markup (see entity-icons.ts), in its resting state unless
// a state is given, drawn for the size its placement renders at — pill size
// by default.
export function entityIcon(type: IconType, state?: string, size: number = ICON_SIZE.pill): string {
  return iconMarkup(iconKind(type), state ?? '', size);
}

// Status classes retain deadline descriptions and group closed lifecycle states.
// The icon carries lifecycle; metadata and rows also mute closed names.
export function markClasses(marks: RefStatus[]): string[] {
  const classes = marks.map((mark) => `tag-status-${mark}`);
  if (marks.some((mark) => mark === 'done' || mark === 'cancelled' || mark === 'ended')) {
    classes.push('tag-status-closed');
  }
  return classes;
}

// Update lifecycle classes and the icon without replacing its reference label.
function applyMarks(host: HTMLElement, marks: RefStatus[], type?: 'project' | 'action' | 'entry'): void {
  // Rewrite the mark classes only when they change: a repaint carrying the
  // same marks must not invalidate the chip's style every minute.
  const present = Array.from(host.classList).filter((name) => name.startsWith('tag-status-'));
  const wanted = new Set(markClasses(marks));
  if (present.length !== wanted.size || present.some((name) => !wanted.has(name))) {
    host.classList.remove(...present);
    host.classList.add(...wanted);
  }
  if (type) {
    const size = host.classList.contains('inline-tag') ? REFERENCE_ICON_SIZE.inline
      : host.classList.contains('ref-row') ? REFERENCE_ICON_SIZE.row : ICON_SIZE.pill;
    setReferenceIcon(host, type, refIconState(type, marks), size);
  }
}

// Fill an element with an entity icon. The markup is generated from constant
// geometry — never user data — so setting innerHTML is safe.
function setIcon(host: HTMLElement, type: IconType, state?: string, size?: number): void {
  host.innerHTML = entityIcon(type, state, size);
}

function referenceLabel(host: Element): HTMLElement {
  const label = el('span', { className: 'tag-text' });
  while (host.firstChild) label.append(host.firstChild);
  host.append(label);
  return label;
}

function validResource(reference: ResourceUrl | undefined): reference is ResourceUrl {
  if (!reference) return false;
  if (reference.target.kind !== 'artifact') return true;
  try {
    assertArtifactId(reference.target.id);
    if (reference.target.filename !== undefined) assertAttachmentFilename(reference.target.filename);
    return true;
  } catch { return false; }
}

function validResourceLink(reference: ResourceUrl | undefined): reference is ResourceUrl {
  if (!validResource(reference)) return false;
  try {
    if (reference.query?.size) resourceView(reference);
    return true;
  } catch { return false; }
}

function localResource(reference: ResourceUrl, opts: RenderOptions): boolean {
  return reference.instance === undefined || !!opts.sameResourceInstance?.(reference.instance);
}

function asideFile(reference: ResourceUrl, opts: RenderOptions): string | null {
  if (reference.region !== undefined) return null;
  const target = reference.target;
  if (target.kind !== 'artifact' && target.kind !== 'asset') return null;
  if (!localResource(reference, opts)) return opts.resourceFileUrl?.(reference) ?? null;
  return (target.kind === 'artifact'
    ? opts.artifactFileUrl?.(target.id, target.filename)
    : opts.assetFileUrl?.(target.path)) ?? null;
}

function artifactLink(id: string, filename: string | undefined, opts: RenderOptions, label?: string, form: 'inline' | 'row' = 'inline'): HTMLAnchorElement {
  const handle = artifactHandle(id, filename);
  const anchor = el('a', {
    className: 'artifact-link',
    href: opts.artifactHref?.(id, filename) ?? handle,
    title: handle,
    textContent: label ?? filename ?? opts.resolveArtifactName?.(id) ?? id,
  });
  wireArtifactLink(anchor, id, filename, opts, form);
  return anchor;
}

function wireArtifactLink(anchor: Element, id: string, filename: string | undefined, opts: RenderOptions, form: 'inline' | 'row' = 'inline'): void {
  anchor.classList.add('artifact-link', ...(form === 'row' ? ['ref-row', 'ref-row-artifact'] : ['inline-tag', 'inline-tag-artifact']));
  anchor.setAttribute('data-ref-hover', `artifact:${artifactHandle(id, filename)}`);
  (anchor as HTMLElement).dataset.asideUrl = artifactHandle(id, filename);
  referenceLabel(anchor);
  setReferenceIcon(anchor, 'content', artifactIconState(opts.resolveArtifact?.(id), filename), REFERENCE_ICON_SIZE[form]);
  anchor.setAttribute('href', opts.artifactHref?.(id, filename) ?? artifactHandle(id, filename));
  if (!opts.onArtifactClick) return;
  wireNavigationLink(anchor, () => opts.onArtifactClick!(id, filename));
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string>,
  children?: (Node | string)[],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'className') node.className = v;
      else if (k === 'textContent') node.textContent = v;
      else node.setAttribute(k, v);
    }
  }
  if (children) {
    for (const child of children) {
      node.append(typeof child === 'string' ? document.createTextNode(child) : child);
    }
  }
  return node;
}

// An activation the browser keeps: a non-primary button or any modifier.
export function isModifiedClick(event: MouseEvent): boolean {
  return event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

// Intercept only an ordinary activation. Modifiers, middle clicks, explicit
// new-window targets, and downloads keep the browser's native link behavior.
function wireNavigationLink(anchor: Element, navigate: () => void): void {
  anchor.addEventListener('click', event => {
    const e = event as MouseEvent;
    if (e.defaultPrevented || isModifiedClick(e)) return;
    if (anchor.hasAttribute('download') || (anchor.getAttribute('target') && anchor.getAttribute('target') !== '_self')) return;
    e.preventDefault();
    e.stopPropagation();
    navigate();
  });
}

function referenceHref(type: 'project' | 'action' | 'entry', id: string, opts: RenderOptions): string {
  return opts.routeHref(buildRoute(type === 'entry'
    ? { filter: opts.activeFilter?.type === 'entry' ? null : opts.activeFilter, doc: null, jump: id }
    : { filter: { type, id }, doc: null }));
}

function wireDateLink(anchor: HTMLAnchorElement, ref: DateReference, opts: RenderOptions, url: string, authored = false): void {
  anchor.classList.add('inline-tag', 'inline-tag-date');
  anchor.dataset.dateHandle = url;
  anchor.dataset.refHover = `date:${dateHandle(ref)}`;
  // A calendar page keyed by the value; constant geometry — never user data.
  const label = authored ? referenceLabel(anchor) : el('time', { className: 'tag-text', dateTime: dateTimeAttribute(ref.start) });
  if (!authored) anchor.append(label);
  anchor.insertAdjacentHTML('afterbegin', iconMarkup('date', dateIconState(ref), REFERENCE_ICON_SIZE.inline));
  bindDisplay(anchor, opts, (node, current) => {
    const display = (stamp: string) => {
      const datetime = dateTimeAttribute(stamp);
      const instant = /(?:Z|[+-]\d{2}:\d{2})$/.test(datetime) ? Date.parse(datetime) : undefined;
      return formatStamp(localDateStamp(stamp), current, instant === undefined ? undefined : { instant });
    };
    if (!authored) setDisplayText(label, `${display(ref.start)}${ref.end ? ` – ${display(ref.end)}` : ''}`);
    const absolute = (stamp: string) => `${stamp} (${weekdayName(stamp.slice(0, 10))})`;
    node.title = `${absolute(ref.start)}${ref.end ? ` / ${absolute(ref.end)}` : ''} · Jump to ${ref.end ? 'range start' : 'timeline'}`;
    describeReference(node, node.title);
    const filter = current.activeFilter?.type === 'entry' ? null : current.activeFilter;
    node.setAttribute('href', current.routeHref(buildRoute({ filter, doc: null, date: ref })));
  });
  if (opts.onDateClick) wireNavigationLink(anchor, () => opts.onDateClick!(ref));
}

function wireAsideLink(anchor: HTMLAnchorElement, reference: ResourceUrl, raw: string, opts: RenderOptions, authored = false): void {
  const target = reference.target;
  const local = localResource(reference, opts);
  const contextual = local && !reference.query?.size && reference.fragment === undefined && reference.region === undefined;
  const href = () => opts.resourceHref?.(reference) ?? (reference.instance
    ? instanceUrl(reference.instance, resourceRoute(reference)) : opts.routeHref(resourceRoute(reference)));
  anchor.dataset.asideUrl = raw;
  anchor.title ||= raw;
  if (!authored && reference.region !== undefined) {
    anchor.textContent = reference.region;
    authored = true;
  }
  if (target.kind === 'project' || target.kind === 'action' || target.kind === 'entry') {
    const { kind: type, id } = target;
    if (!authored) {
      const name = local ? opts.resolveName(type, id) : id;
      anchor.textContent = name === id ? raw : name;
    }
    const label = referenceLabel(anchor);
    if (!authored && local && type === 'entry') bindDisplay(label, opts, (node, current) => {
      const name = current.resolveName(type, id);
      setDisplayText(node, name === id ? raw : name);
    });
    anchor.classList.add('inline-tag', `inline-tag-${type}`);
    if (local) {
      anchor.dataset.refType = type;
      anchor.dataset.refId = id;
      anchor.classList.toggle('is-active', isActiveRef(opts, type, id));
      applyRefStatus(anchor, type, id, opts);
    } else setReferenceIcon(anchor, type, refIconState(type, []), REFERENCE_ICON_SIZE.inline);
    anchor.setAttribute('href', contextual && !opts.resourceHref ? referenceHref(type, id, opts) : href());
    if (contextual) wireNavigationLink(anchor, () => opts.onTagClick({ type, id }, anchor));
    else if (opts.onResourceClick) wireNavigationLink(anchor, () => opts.onResourceClick!(reference));
    return;
  }
  if (target.kind === 'artifact') {
    if (!authored) {
      const name = target.filename ?? (local ? opts.resolveArtifactName?.(target.id) : undefined);
      anchor.textContent = name && name !== target.id ? name : raw;
    }
    if (contextual) {
      wireArtifactLink(anchor, target.id, target.filename, opts);
      anchor.dataset.asideUrl = raw;
      if (opts.resourceHref) anchor.setAttribute('href', href());
      return;
    }
    anchor.classList.add('artifact-link', 'inline-tag', 'inline-tag-artifact');
    referenceLabel(anchor);
    setReferenceIcon(anchor, 'content', artifactIconState(local ? opts.resolveArtifact?.(target.id) : undefined, target.filename), REFERENCE_ICON_SIZE.inline);
  } else {
    if (!authored) anchor.textContent = target.kind === 'asset' ? assetDisplayName(target.path)
      : isInspectionTarget(target) ? resourceName(target) : raw;
    anchor.classList.add('inline-tag');
    referenceLabel(anchor);
    if (target.kind === 'asset') setReferenceIcon(anchor, 'content', fileIconState(target.path), REFERENCE_ICON_SIZE.inline);
  }
  anchor.setAttribute('href', href());
  if (opts.onResourceClick) wireNavigationLink(anchor, () => opts.onResourceClick!(reference));
}

function locationMapHref(ref: LocationReference): string {
  const map = new URL('https://maps.apple.com/place');
  map.searchParams.set('coordinate', `${ref.geo!.latitude},${ref.geo!.longitude}`);
  if (ref.postal) map.searchParams.set('address', ref.postal.join(', '));
  return map.href;
}

function locationChip(ref: LocationReference, handle: string, authored?: HTMLAnchorElement, markdownLabel?: string): HTMLElement {
  const host = ref.geo ? authored ?? el('a') : el('span');
  if (authored && host !== authored) {
    host.title = authored.title;
    while (authored.firstChild) host.append(authored.firstChild);
    authored.replaceWith(host);
  }
  host.classList.add('inline-tag', 'inline-tag-location');
  host.dataset.locationHandle = handle;
  const label = el('span', {className: 'location-label tag-text'});
  const hasAuthoredLabel = !!authored && (!!host.textContent || !!host.querySelector('img'));
  if (hasAuthoredLabel) {
    host.dataset.locationLabel = host.textContent ?? '';
    if (markdownLabel !== undefined) host.dataset.locationMarkdownLabel = markdownLabel;
    while (host.firstChild) label.append(host.firstChild);
  } else label.textContent = locationDisplay(ref);
  // The pin around its point, or pending without coordinates; constant
  // geometry — never user data.
  host.insertAdjacentHTML('afterbegin', iconMarkup('location', locationIconState(ref), REFERENCE_ICON_SIZE.inline));
  host.append(label);
  const description = `${handle} · ${ref.geo ? 'Open in Apple Maps' : 'Coordinates unavailable'}`;
  host.title ||= description;
  if (ref.geo) describeReference(host, description);
  else host.append(el('span', { className: 'ref-description ref-explanation', textContent: ' Coordinates unavailable' }));
  if (ref.geo) {
    const anchor = host as HTMLAnchorElement;
    anchor.dataset.refHover = `location:${locationHandle(ref)}`;
    anchor.href = locationMapHref(ref);
    anchor.target ||= '_blank';
    anchor.rel = 'noopener';
  } else host.classList.add('is-unresolved');
  return host;
}

let nextControlId = 1;
function controlId(prefix: string): string { return `${prefix}-${nextControlId++}`; }

const MARK_DESCRIPTIONS: Record<RefStatus, string> = {
  due: 'deadline due', overdue: 'deadline overdue', scheduled: 'scheduled',
  backlog: 'unscheduled', slipped: 'schedule lapsed', done: 'done',
  cancelled: 'cancelled', recurring: 'recurring', open: 'open', ended: 'ended',
};
function referenceDescription(type: 'project' | 'action' | 'entry', marks: RefStatus[]): string {
  return [type[0].toUpperCase() + type.slice(1), ...marks.map(mark => MARK_DESCRIPTIONS[mark])].join('; ');
}
// Explicitly referenced hidden text contributes to the description, while
// the authored link text remains its accessible name and visible label.
function describeReference(host: HTMLElement, text: string): void {
  let description = host.querySelector<HTMLElement>(':scope > .ref-description');
  if (!description) {
    description = el('span', { className: 'ref-description', id: controlId('ref-description') });
    description.hidden = true;
    host.appendChild(description);
    const existing = host.getAttribute('aria-describedby');
    host.setAttribute('aria-describedby', [existing, description.id].filter(Boolean).join(' '));
  }
  setDisplayText(description, text);
}

// Icon, name, status, selection and native navigation shared by reference forms.
function refChip(
  type: 'project' | 'action' | 'entry',
  id: string,
  opts: RenderOptions,
  className: string,
): HTMLElement {
  const span = el('a', { className, href: referenceHref(type, id, opts) });
  if (isActiveRef(opts, type, id)) span.classList.add('is-active');
  span.dataset.asideUrl = formatResourceUrl({ target: entityResourceTarget({ type, id }) });
  span.dataset.refType = type;
  span.dataset.refId = id;
  span.title = id;
  const label = el('span', { className: 'tag-text', textContent: opts.resolveName(type, id) });
  if (type === 'entry') bindDisplay(label, opts, (node, current) => setDisplayText(node, current.resolveName(type, id)));
  span.appendChild(label);
  applyRefStatus(span, type, id, opts);
  wireNavigationLink(span, () => opts.onTagClick({ type, id }, span));
  return span;
}

// Dress a chip in the marks of the entity it references.
export function applyRefStatus(
  chip: HTMLElement,
  type: 'project' | 'action' | 'entry',
  id: string,
  opts: RenderOptions,
): void {
  bindDisplay(chip, opts, (node, current) => {
    const marks = current.refMarks(type, id);
    applyMarks(node, marks, type);
    describeReference(node, referenceDescription(type, marks));
  });
}

// Replace each mention a prose text node carries with its chip. Nodes are
// collected before any is rewritten; code, links, and location chips keep
// their authored text. `keepEmptyTail` leaves a text node after a final mention
// even when nothing follows it.
function replaceMentions<M extends { index: number; length: number }>(
  root: HTMLElement, find: (text: string) => M[], chip: (mention: M) => Node, keepEmptyTail = true): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const found: [Text, M[]][] = [];
  let node: Text | null;
  while ((node = walker.nextNode() as Text | null)) {
    if (node.parentElement?.closest('pre, code, a, .inline-tag-location, .literal-reference')) continue;
    const mentions = find(node.data);
    if (mentions.length) found.push([node, mentions]);
  }
  for (const [textNode, mentions] of found) {
    const frag = document.createDocumentFragment();
    let lastIndex = 0;
    for (const mention of mentions) {
      frag.append(document.createTextNode(textNode.data.slice(lastIndex, mention.index)), chip(mention));
      lastIndex = mention.index + mention.length;
    }
    if (keepEmptyTail || lastIndex < textNode.data.length) frag.append(document.createTextNode(textNode.data.slice(lastIndex)));
    textNode.parentNode!.replaceChild(frag, textNode);
  }
}

type MarkdownSource = 'record' | 'entry' | 'file';

function markdownUriMatcher(schemes: readonly string[] = []): RegExp {
  // ALLOWED_URI_REGEXP replaces DOMPurify's matcher. Keep its standard schemes
  // and distinguish relative paths using the full URI scheme syntax, including digits.
  const standardSchemes = '(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|aside';
  const configuredSchemes = assertWebappAllowedLinkSchemes(schemes).map(scheme => scheme.replace(/[+.]/g, '\\$&'));
  return new RegExp(`^(?:(?:${[standardSchemes, ...configuredSchemes].join('|')}):|(?![a-z][a-z0-9+.-]*:))`, 'i');
}

const defaultMarkdownUriMatcher = markdownUriMatcher();

// A record's body as it reads in a detail view.
function detailBody(markdown: string, opts: RenderOptions, baseFile: string, source?: MarkdownSource): HTMLElement {
  const body = renderContent(markdown, opts, baseFile, source);
  body.classList.add('detail-body');
  return body;
}

function renderReference(type: 'project' | 'action' | 'entry', id: string, opts: RenderOptions, form: 'pill' | 'row'): HTMLElement {
  const link = refChip(type, id, opts, form === 'pill' ? `tag tag-${type}` : `ref-row ref-row-${type}`);
  if (type === 'action' && id.startsWith('~')) link.appendChild(el('span', { className: 'ref-note', textContent: 'Projected' }));
  return link;
}

// Keep reference links and footnotes defined outside the selected range.
// Only definitions are imported. Surrounding prose and media never mount.
function regionMarkdown(body: string, source: string): string {
  if (!source.includes(']:')) return body;
  const lexer = new Marked(...markdownExtensions, footnotes('region').extension);
  const definitions: string[] = [];
  lexer.walkTokens(lexer.lexer(source), token => {
    if (token.type === 'def' || token.type === 'footnoteDefinition') definitions.push(token.raw);
  });
  // An indented first block would otherwise continue the last footnote.
  return definitions.length ? definitions.join('\n\n') + '\n\n<!-- -->\n\n' + body : body;
}

function embedRegion(image: HTMLImageElement, reference: ResourceUrl, opts: RenderOptions, nested: boolean): void {
  const parent = image.parentElement!;
  const standalone = parent.matches('p, li') && parent.children.length === 1 && !parent.textContent?.trim();
  const local = localResource(reference, opts);
  const label = image.alt || reference.region!;
  const sourceLink = () => {
    const link = el('a', { textContent: label });
    wireAsideLink(link, reference, formatResourceUrl(reference), opts, true);
    return link;
  };
  // Keep nested references navigable without recursively expanding a cycle.
  if (nested || !standalone || image.closest('a')) {
    image.replaceWith(image.closest('a') ? document.createTextNode(label) : sourceLink());
    return;
  }
  const source = local ? opts.resolveRegionSource?.(reference.target) : undefined;
  const region = source && parseRegions(source.markdown).regions.find(item => item.id === reference.region);
  let content: HTMLElement;
  if (region && source) {
    content = renderContent(regionMarkdown(region.body, source.markdown), opts, source.file,
      reference.target.kind === 'entry' ? 'entry' : 'record', reference);
    content.setAttribute('role', 'group');
    content.setAttribute('aria-label', label);
  } else {
    content = el('p', { className: 'region-unavailable' });
    content.append(sourceLink(), local ? ' (region unavailable)' : ' (open in the source instance)');
  }
  if (local) registerRegionEmbed(content, reference.target);
  (parent.matches('p') ? parent : image).replaceWith(content);
}

// `baseFile` is the root-relative path of the file the markdown came from;
// relative links are resolved against it and opened in-app as assets.
function renderContent(markdown: string, opts: RenderOptions, baseFile: string, source: MarkdownSource = 'record', origin?: ResourceUrl): HTMLElement {
  const renderer = new Renderer();
  renderAlerts(renderer);
  renderHtml(renderer);
  const renderText = renderer.text.bind(renderer);
  const renderLink = renderer.link.bind(renderer);
  const locationLabels = new Map<string, {handle: string; markdown: string; title: string | null}>();
  const locationMarker = `aside-location-${Math.random().toString(36).slice(2)}-`;
  renderer.link = token => {
    let html = renderLink(token);
    if (token.href.startsWith('aside:/location/')) {
      // A temporary title survives sanitizing without allowing authored data-*
      // attributes. Restore the title before wiring the link; the original
      // Markdown label is only presentation/copy metadata, never location data.
      const marker = `${locationMarker}${locationLabels.size}`;
      locationLabels.set(marker, {handle: token.href, markdown: token.text, title: token.title ?? null});
      html = html.replace(/^<a\b[^>]*>/, opening => `${opening.replace(/\s+title="[^"]*"/, '').slice(0, -1)} title="${marker}">`);
    }
    return /\]\(\s*<?\\#/.test(token.raw) ? html.replace('href="#', 'href="&#35;') : html;
  };
  renderer.text = (token) => token.type === 'escape' && token.text === '#' ? '&#35;' : renderText(token);
  const prefix = controlId('md');
  const notes = markdown.includes('[^') ? footnotes(prefix) : undefined;
  const parser = notes ? new Marked(...markdownExtensions, notes.extension) : markdownParser;
  const rawHtml = parser.parse(markdown, { async: false, renderer, breaks: source === 'entry' })
    + (notes?.render(renderer) ?? '');
  // Markdown escapes and HTML entities can display a hash without spelling a
  // reference in the source. Keep those hashes literal through linkification.
  let literalHash = `\uE000aside-literal-${Math.random().toString(36).slice(2)}\uE001`;
  while (rawHtml.includes(literalHash)) literalHash += '\uE002';
  const protectedHtml = rawHtml.replace(/&#(?:0*35(?!\d)|x0*23(?![\da-f]));?|&num;/gi, literalHash);
  const wrapper = el('div', { className: 'rendered-content' });
  // Allow only the region declaration. Content quoting the app's own markup must not
  // inject nodes the flow's [data-entry-id] anchor and jump queries would find.
  const template = document.createElement('template');
  let allowedUris = defaultMarkdownUriMatcher;
  if (opts.allowedLinkSchemes?.length) {
    try { allowedUris = markdownUriMatcher(opts.allowedLinkSchemes); }
    catch { /* A malformed list leaves only standard schemes enabled. */ }
  }
  template.innerHTML = DOMPurify.sanitize(protectedHtml, {
    // Authored CSS can inspect private metadata elsewhere in the app DOM and
    // disclose matching values through network requests, without any scripts.
    ALLOW_DATA_ATTR: false, ADD_ATTR: ['data-region'], ADD_TAGS: ['iframe'], FORBID_TAGS: ['style'], FORBID_ATTR: ['srcdoc', 'style'],
    ALLOWED_URI_REGEXP: allowedUris,
  });
  // Process in inert template content: no authored iframe is mounted before
  // its URL is resolved and its privileges are replaced by app-owned defaults.
  for (const authored of template.content.querySelectorAll('iframe')) {
    const src = authored.getAttribute('src') ?? '';
    const reference = parseResourceUrl(src);
    const target = reference?.target;
    const local = baseFile ? resolveRelativePath(baseFile, src) : null;
    let url: string | null = null;
    if (!src.includes(literalHash)) {
      if (validResource(reference)) url = asideFile(reference, opts);
      else if (local) url = opts.assetFileUrl?.(local) ?? null;
      else if (/^https?:\/\//i.test(src)) {
        try {
          const parsed = new URL(src);
          if (!parsed.username && !parsed.password) url = parsed.href;
        } catch { /* Invalid destinations never become browsing contexts. */ }
      }
    }
    if (!url) { authored.remove(); continue; }
    const sameInstance = !reference || localResource(reference, opts);
    const attachment = sameInstance && target?.kind === 'artifact' && target.filename;
    const filePath = attachment ? artifactAttachmentRelativePath(target.id, attachment)
      : sameInstance && target?.kind === 'asset' ? target.path : local ?? undefined;
    const frame = webpageFrame(authored.getAttribute('title') ?? '', filePath, attachment ? target.id : undefined);
    frame.src = url;
    const height = authored.getAttribute('height') ?? '';
    if (/^\d+$/.test(height)) frame.style.height = `${Math.min(2000, Math.max(100, Number(height)))}px`;
    authored.replaceWith(frame);
    opts.onWebpageReady?.(frame);
  }
  wrapper.appendChild(template.content);
  // Never let repaired HTML or a duplicate ID select an arbitrary region.
  if (wrapper.querySelector('[data-region]')) {
    const valid = new Set(source === 'file' ? [] : parseRegions(markdown).regions.map(region => region.id));
    for (const element of wrapper.querySelectorAll<HTMLElement>('[data-region]')) {
      if (!valid.has(element.dataset.region!) || !element.matches('div,h1,h2,h3,h4,h5,h6') || element.closest('pre,code,svg')) {
        element.removeAttribute('data-region');
      }
    }
  }
  const sections = prepareHeadings(wrapper, prefix, literalHash);

  for (const anchor of Array.from(wrapper.querySelectorAll('a[href]'))) {
    if (anchor.closest('pre, code')) continue;
    const destination = anchor.getAttribute('href') ?? '';
    // An escaped hash can delimit a fragment inside an Aside destination.
    const href = /^aside:/i.test(destination) ? destination.replaceAll(literalHash, '#') : destination;
    if (notes && href.startsWith(`#${prefix}-`) && /^#[\w-]+$/.test(href)) {
      const target = wrapper.querySelector<HTMLElement>(href);
      if (target) wireNavigationLink(anchor, () => jumpToSection(target));
      continue;
    }
    const locationLabel = locationLabels.get(anchor.getAttribute('title') ?? '');
    if (locationLabel) {
      if (locationLabel.title !== null) anchor.setAttribute('title', locationLabel.title);
      else anchor.removeAttribute('title');
    }
    if (href.includes(literalHash)) continue;
    // Marked can URI-encode an authored destination. Validate its original
    // spelling so an invalid raw postal value cannot become a valid handle.
    const locationHandle = locationLabel?.handle ?? href;
    const location = parseLocationHandle(locationHandle);
    if (location) {
      locationChip(location, locationHandle, anchor as HTMLAnchorElement, locationLabel?.markdown);
      continue;
    }
    const date = parseDateHandle(href);
    if (date) {
      wireDateLink(anchor as HTMLAnchorElement, date, opts, href, true);
      continue;
    }
    const resource = parseResourceUrl(href);
    if (validResourceLink(resource)) {
      wireAsideLink(anchor as HTMLAnchorElement, resource, href, opts, true);
      continue;
    }
    if (/^aside:/i.test(href)) {
      anchor.removeAttribute('href');
      continue;
    }
    if (origin && href.startsWith('#')) {
      // A fragment in an embed addresses the full source, including headings
      // outside the region. Footnotes above are local to each rendering.
      // A heading slug computed for a subset need not match its full-document
      // slug. Link generated permalinks to the explicit region instead.
      const reference = anchor.classList.contains('heading-link')
        ? { target: origin.target, region: anchor.parentElement?.dataset.region ?? origin.region }
        : { target: origin.target, fragment: safeDecode(href.slice(1)) };
      anchor.setAttribute('href', opts.resourceHref?.(reference) ?? opts.routeHref(resourceRoute(reference)));
      if (opts.onResourceClick) wireNavigationLink(anchor, () => opts.onResourceClick!(reference));
      continue;
    }
    const section = href.startsWith('#') && sections.get(safeDecode(href.slice(1)));
    if (section) {
      const url = (opts.markdownHref ?? '') + href;
      anchor.setAttribute('href', url);
      wireNavigationLink(anchor, () => {
        opts.onSectionClick?.(url);
        jumpToSection(section);
      });
      continue;
    }
    const assetPath = baseFile ? resolveRelativePath(baseFile, href) : null;
    if (assetPath) {
      anchor.classList.add('asset-link', 'inline-tag', 'inline-tag-asset');
      anchor.setAttribute('data-ref-hover', `asset:${assetPath}`);
      referenceLabel(anchor);
      setReferenceIcon(anchor, 'content', fileIconState(assetPath), REFERENCE_ICON_SIZE.inline);
      // Real href so copy/middle-click deep-link; in-app handling on plain click.
      const hash = href.includes('#') ? href.slice(href.indexOf('#')) : '';
      const route = buildRoute({ filter: opts.activeFilter, doc: { kind: 'asset', path: assetPath } });
      anchor.setAttribute('href', opts.routeHref(route) + hash);
      wireNavigationLink(anchor, () => hash ? opts.onAssetClick(assetPath, hash) : opts.onAssetClick(assetPath));
    } else if (/^https?:/i.test(href)) {
      anchor.setAttribute('target', '_blank');
      anchor.setAttribute('rel', 'noopener');
    }
  }

  // Local media is read relative to the containing file; qualified resources
  // retain their named instance and never register with this preview's SDK.
  const embeds: [HTMLImageElement, ResourceUrl][] = [];
  for (const media of Array.from(wrapper.querySelectorAll('img[src], video[src], audio[src], source[src], track[src], video[poster]'))) {
    if (media.closest('pre, code')) continue;
    for (const attribute of ['src', 'poster']) {
      const authored = media.getAttribute(attribute);
      if (!authored || authored.includes(literalHash)) continue;
      const reference = parseResourceUrl(authored);
      if (validResource(reference)) {
        if (reference.region !== undefined) {
          media.removeAttribute(attribute);
          if (media instanceof HTMLImageElement && validResourceLink(reference)) embeds.push([media, reference]);
          continue;
        }
        if (reference.target.kind === 'artifact' && media instanceof HTMLImageElement && localResource(reference, opts)) {
          media.dataset.artifactHandle = artifactHandle(reference.target.id, reference.target.filename);
        }
        const url = asideFile(reference, opts);
        if (url) media.setAttribute(attribute, url);
        else media.removeAttribute(attribute);
      } else if (/^aside:/i.test(authored)) media.removeAttribute(attribute);
      else {
        const local = baseFile ? resolveRelativePath(baseFile, authored) : null;
        if (!local) continue;
        const url = opts.assetFileUrl?.(local);
        if (url) media.setAttribute(attribute, url);
        else media.removeAttribute(attribute);
      }
    }
  }

  // Work on prose text nodes after parsing; code and link labels stay literal.
  replaceMentions(wrapper, matchResourceUrls, ({ url, raw }) => {
    if (!validResourceLink(url)) return el('span', { className: 'literal-reference', textContent: raw });
    const anchor = el('a');
    wireAsideLink(anchor, url, raw, opts);
    return anchor;
  }, false);
  replaceMentions(wrapper, dateMentions, ({ ref, url }) => {
    const anchor = el('a');
    wireDateLink(anchor, ref, opts, url);
    return anchor;
  });
  replaceMentions(wrapper, locationMentions, ({ ref, handle }) => locationChip(ref, handle));

  if (protectedHtml !== rawHtml) {
    const literals = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
    let node: Text | null;
    while ((node = literals.nextNode() as Text | null)) {
      if (node.data.includes(literalHash)) node.data = node.data.split(literalHash).join('#');
    }
    for (const element of Array.from(wrapper.querySelectorAll('*'))) {
      for (const attr of Array.from(element.attributes)) {
        if (attr.value.includes(literalHash)) element.setAttribute(attr.name, attr.value.split(literalHash).join('#'));
      }
    }
  }
  prepareDiagrams(wrapper);
  prepareWideBlocks(wrapper);
  // Expand last so the host never processes the source's markup a second time.
  for (const [image, reference] of embeds) embedRegion(image, reference, opts, !!origin);
  return wrapper;
}

function weekdayName(date: string): string {
  return calendarLabel(date, { weekday: 'short' });
}

// A status pill's hover text: its scheduled moment, where it carries one.
export function pillHoverTitle(pill: SummaryPill, format: DateTimeFormat): string {
  return pill.hover ? `${pill.hover.prefix} ${formatScheduledStamp(pill.hover.stamp, pill.hover.timezone, format)}${pill.hover.suffix ?? ''}` : '';
}

// Zoned schedules display in the browser zone and retain the authored clock
// visibly. A crossed day includes both dates; all-day and floating values keep
// their authored form.
export function formatScheduledStamp(stamp: string, timezone: string | undefined, format: DateTimeFormat): string {
  if (!timezone || stamp.length <= 10) return formatStamp(stamp, format);
  const instant = scheduleInstant(stamp, timezone);
  if (instant === undefined) return `${formatStamp(stamp, format)} (${timezone}; invalid schedule)`;
  const local = wallTimeAt(instant);
  const original = local.slice(0, 10) === stamp.slice(0, 10) ? formatClock(stamp, format, undefined, { instant, timeZone: timezone }) : formatStamp(stamp, format, { instant, timeZone: timezone });
  return `${formatStamp(local, format, { instant })} (${original} ${timezone})`;
}

function scheduleAnnotation(stamp: string, timezone: string, opts: RenderOptions): HTMLElement {
  const text = bindDisplay(el('span', { className: 'schedule-time' }), opts, (node, current) => setDisplayText(node, formatScheduledStamp(stamp, timezone, current)));
  text.dataset.scheduled = stamp;
  text.dataset.timezone = timezone;
  return text;
}

// A gutter marker on the first (latest) entry of a day, showing only the
// units that changed since `prev`, the day above it in the flow: the day
// number within a month, month + day at a month boundary, year + month + day
// at a year boundary or at the top of the flow.
export function renderDateMarker(date: string, prev: string | null, prefs: DateTimePreferences = { timeFormat: 'locale' }): HTMLElement {
  const marker = el('div', { className: 'date-marker' });
  marker.dataset.date = date;
  if (!prev) marker.classList.add('is-first');
  const paint = (node: HTMLElement, current: DateTimePreferences) => {
    const columns = dateColumns(date, current);
    const visible = columns.map(part => part.type === 'year' ? !prev || prev.slice(0, 4) !== date.slice(0, 4)
      : part.type === 'month' ? !prev || prev.slice(0, 7) !== date.slice(0, 7) : part.type !== 'literal');
    const keys = new Set(columns.map(part => part.key));
    for (const span of Array.from(node.children) as HTMLElement[]) if (!keys.has(span.dataset.datePart!)) span.remove();
    columns.forEach((part, index) => {
      const show = part.type === 'literal'
        ? (index === 0 || visible[index - 1]) && (index === columns.length - 1 || visible.slice(index + 1).some(Boolean)) : visible[index];
      let span = node.querySelector<HTMLElement>(`[data-date-part="${part.key}"]`);
      if (!span) {
        span = el('span', { className: `dm-${part.type} dm-date-part` });
        span.dataset.datePart = part.key;
      }
      if (node.children[index] !== span) node.insertBefore(span, node.children[index] ?? null);
      setDisplayText(span, show ? part.value : '');
      span.style.width = `${part.width}ch`;
    });
    node.title = formatDate(date, current.dateFormat);
  };
  if ('nowDate' in prefs) bindDisplay(marker, prefs as RenderOptions, paint);
  else paint(marker, prefs);
  return marker;
}

// The separation at which the incoming value contacts the latched one and
// starts pushing it — roughly the glyph height plus a hair of daylight
// for the 12px mono date in its 20px line box, so the pair reads as one
// connected reel rather than two boxes a full line apart.
const LATCH_CONTACT_PX = 13;

// Render the latched readout with the next day riding in: `from` is the
// latched date, `to` the approaching day, and `ghostY` that day's marker
// distance below the readout row in px (Infinity when out of range). Each
// unit whose value changes carries a second span translated to the marker's
// real position — one visible instance, the chip's copy continuing it
// seamlessly as the marker passes behind the chip's solid backdrop — and on
// contact it pushes the old value up and out, one connected roll. Every
// position is a pure function of the scroll, so reversing rewinds it.
// Unchanged units hold still; a day tick rolls just the day number.
export function scrubLatchDate(chip: HTMLElement, from: string, to: string | null, ghostY: number, prefs: DateTimePreferences = { timeFormat: 'locale' }): void {
  const a = dateColumns(from, prefs);
  const b = to ? dateColumns(to, prefs) : a;
  const y = Math.min(Math.max(ghostY, 0), 100);
  const row = chip.querySelector<HTMLElement>('.latch-date-row');
  if (!row) return;
  const keys = new Set(a.map(part => part.key));
  for (const cell of Array.from(row.children) as HTMLElement[]) if (!keys.has(cell.dataset.datePart!)) cell.remove();
  a.forEach((part, index) => {
    const fromVal = part.value, toVal = b[index]?.value ?? fromVal;
    let cell = row.querySelector<HTMLElement>(`[data-date-part="${part.key}"]`);
    if (!cell) {
      cell = el('div', { className: `latch-unit latch-${part.type}` });
      cell.dataset.datePart = part.key;
    }
    if (row.children[index] !== cell) row.insertBefore(cell, row.children[index] ?? null);
    if (cell.dataset.from !== fromVal || cell.dataset.to !== toVal || cell.dataset.width !== String(part.width)) {
      cell.dataset.from = fromVal; cell.dataset.to = toVal; cell.dataset.width = String(part.width);
      cell.replaceChildren(el('span', { className: `dm-${part.type}`, textContent: fromVal }));
      if (toVal !== fromVal) cell.appendChild(el('span', { className: `dm-${part.type}`, textContent: toVal }));
      for (const span of Array.from(cell.children) as HTMLElement[]) span.style.width = `${part.width}ch`;
    }
    const outgoing = cell.children[0] as HTMLElement;
    const incoming = cell.children[1] as HTMLElement | undefined;
    const push = incoming && y < LATCH_CONTACT_PX ? y - LATCH_CONTACT_PX : 0;
    outgoing.style.transform = push ? `translateY(${push}px)` : '';
    if (incoming) incoming.style.transform = `translateY(${y}px)`;
  });
}

// The entry timestamp doubles as its permalink handle. Its href is the
// entry's jump route within the current instance and project/action filter, so
// copy-link / middle-click / new-tab all deep-link to the card; a plain click
// scrolls the entry to the top of the flow and pushes that URL.
function renderTimeHandle(entryId: string, timeStr: string, opts: RenderOptions): HTMLElement {
  const href = referenceHref('entry', entryId, opts);
  const link = el('a', {
    className: 'em-time',
    href,
    title: 'Scroll to this entry',
    textContent: timeStr,
  });
  bindDisplay(link, opts, (node, current) => setDisplayText(node,
    document.documentElement.dataset.timelineLayout === 'stacked' ? formatStamp(entryId, current) : formatTime(entryId, current)));
  wireNavigationLink(link, () => opts.onEntryTimeClick(entryId));
  return link;
}

function firstEntryContent(content: HTMLElement): Node | undefined {
  for (const first of content.childNodes) {
    if (first.nodeType === Node.TEXT_NODE) {
      if (first.textContent?.trim()) return first;
      continue;
    }
    if (!(first instanceof Element) || first.tagName === 'HR') continue;
    return first;
  }
  return undefined;
}

export function renderEntry(
  entry: Entry,
  opts: RenderOptions,
  container: HTMLElement,
  // Present on the first (latest) entry of a day. In the gutter, it shares
  // the margin's first line; in stacked layouts, it anchors the calendar.
  // `weekStart` marks the first entry of a Mon–Sun week — its divider
  // extends across the gutter as the week seam.
  marker?: { date: string; prev: string | null; weekStart?: boolean },
): HTMLElement {
  const card = el('article', { className: 'entry-card' });
  card.dataset.entryId = entry.meta.created;
  if (marker?.weekStart) card.classList.add('week-start');

  const margin = el('div', { className: 'entry-margin' });
  if (marker) margin.appendChild(renderDateMarker(marker.date, marker.prev, opts));

  const timeStr = formatTime(entry.meta.created, opts);
  if (timeStr) {
    margin.appendChild(renderTimeHandle(entry.meta.created, timeStr, opts));
  }

  card.appendChild(margin);

  const body = el('div', { className: 'entry-body' });

  const projectIds = entry.meta.projects || [];
  const actionIds = entry.meta.actions || [];

  if (projectIds.length > 0 || actionIds.length > 0) {
    const tagRow = renderCompactTagRow(projectIds, actionIds, opts);
    body.appendChild(tagRow);
  }

  const content = renderContent(entry.content, { ...opts, markdownHref: referenceHref('entry', entry.meta.created, opts) },
    weekFilePath(entry.weekFile), 'entry');
  content.classList.add('entry-content');
  if (!projectIds.length && !actionIds.length) {
    const first = firstEntryContent(content);
    if (first instanceof Element && first.classList.contains('wide-block')) card.classList.add('entry-wide-start');
  }
  body.appendChild(content);

  card.appendChild(body);
  container.appendChild(card);
  return card;
}

function renderCompactTagRow(
  projectIds: string[],
  actionIds: string[],
  opts: RenderOptions,
): HTMLElement {
  const row = el('div', { className: 'entry-tag-row' });

  if (projectIds.length > 0) {
    const group = renderTagGroup('project', projectIds, opts);
    row.appendChild(group);
  }

  if (actionIds.length > 0) {
    const group = renderTagGroup('action', actionIds, opts);
    row.appendChild(group);
  }

  return row;
}

function renderTagGroup(
  type: 'project' | 'action',
  ids: string[],
  opts: RenderOptions,
): HTMLElement {
  const group = el('span', { className: 'tag-group', id: controlId('tag-group') });
  const autoExpand = type === 'project' ? opts.expandProjects : opts.expandActions;
  setTagGroupState(group, type, ids, opts, ids.length > 1 && autoExpand);
  return group;
}

function setTagGroupState(
  group: HTMLElement,
  type: 'project' | 'action',
  ids: string[],
  opts: RenderOptions,
  expanded: boolean,
): void {
  const retainFocus = group.contains(document.activeElement);
  group.innerHTML = '';
  group.classList.toggle('is-expanded', expanded);

  const count = expanded ? ids.length : 1;
  for (let i = 0; i < count; i++) {
    const tag = renderReference(type, ids[i], opts, 'pill');
    const name = opts.resolveName(type, ids[i]);
    // Ellipsized timeline pills retain the complete name on hover.
    tag.title = name === ids[i] ? ids[i] : `${name}\n${ids[i]}`;
    group.appendChild(tag);
  }

  if (ids.length <= 1) return;

  // The bubble past the shown tags: a collapse arrow when expanded, else the
  // +N count folding the rest behind it.
  const pill = el('button', {
    type: 'button',
    'aria-controls': group.id,
    'aria-expanded': String(expanded),
    'aria-label': expanded ? `Collapse ${type} tags` : `Show ${ids.length - 1} more ${type === 'project' ? 'projects' : 'actions'}`,
    className: `tag-bubble tag-bubble-${type}${expanded ? ' tag-bubble-collapse' : ''}`,
    textContent: expanded ? '←' : `+${ids.length - 1}`,
  });
  if (!expanded) {
    // The entities folded behind this bubble — carry their state onto it:
    // the active filter's highlight, and the co-hover of a hidden entity when one
    // of its other references is hovered elsewhere (matched by `data-ref-hidden`).
    // The bubble carries the hidden selected tag's lifecycle classes;
    // its +N label leaves no room for an icon.
    const hidden = ids.slice(count);
    const activeHidden = hidden.find((id) => isActiveRef(opts, type, id));
    if (activeHidden !== undefined) {
      pill.classList.add('is-active');
      bindDisplay(pill, opts, (node, current) => {
        const marks = current.refMarks(type, activeHidden);
        applyMarks(node, marks);
        describeReference(node, `Hidden active ${type}: ${current.resolveName(type, activeHidden)}. ${referenceDescription(type, marks)}`);
      });
    }
    pill.dataset.refHidden = hidden.map((id) => `${type}:${id}`).join(' ');
    pill.title = ids.slice(1).map(id => opts.resolveName(type, id)).join(', ');
  }
  pill.addEventListener('click', (e) => {
    e.stopPropagation();
    setTagGroupState(group, type, ids, opts, !expanded);
  });
  group.appendChild(pill);
  if (retainFocus) pill.focus({ preventScroll: true });
}

// Native reader lifecycle and scheduling facts. Relative values retain their
// absolute stamp on hover and show authored timezone annotations alongside.
function statusPills(type: 'project' | 'action', read: (opts: RenderOptions) => SummaryPill[], opts: RenderOptions): HTMLElement {
  const row = el('div', { className: 'status-pills' });
  // Retain the slots even while absent: a clock correction can bring the
  // no-calendar exception back without replacing surviving labels.
  for (let index = 0; index < 3; index++) {
    const pill = el('div', { className: `status-pill tag-${type}` });
    const label = el('span', { className: 'tag-text' });
    pill.appendChild(label);
    bindDisplay(pill, opts, (node, current) => {
      const state = read(current)[index];
      node.hidden = !state;
      if (!state) return;
      node.classList.toggle('pill-exception', !!state.exception);
      node.title = pillHoverTitle(state, current);
      setDisplayText(label, state.label);
      applyMarks(node, state.marks);
    });
    row.appendChild(pill);
    const annotation = el('span', { className: 'schedule-time' });
    bindDisplay(annotation, opts, (node, current) => {
      const hover = read(current)[index]?.hover;
      node.hidden = !hover?.timezone;
      if (hover?.timezone) setDisplayText(node, formatScheduledStamp(hover.stamp, hover.timezone, current));
    });
    row.appendChild(annotation);
  }
  return row;
}

// The shared list reference filters the flow to its entity.
function filterTag(type: 'project' | 'action' | 'entry', id: string, opts: RenderOptions): HTMLElement {
  return renderReference(type, id, opts, 'row');
}

// Each row hangs on a rail (drawn by the timeline-list CSS) behind a fixed
// date gutter; the date prints only where it changes, so a run of same-dated
// rows reads as one stretch of time.
function timelineRows(rows: { stamp?: string; row: HTMLElement }[], opts: RenderOptions): HTMLElement[] {
  let prev: string | undefined;
  return rows.map(({ stamp, row }, index) => {
    const label = stamp ? relativeDate(stamp, opts.nowDate) : '';
    const wrap = el('span', { className: 'timeline-row' });
    wrap.appendChild(bindDisplay(el('span', { className: 'row-when', textContent: label === prev ? '' : label }), opts, (node, current) => {
      const value = stamp ? relativeDate(stamp, current.nowDate) : '';
      const previous = rows[index - 1]?.stamp;
      setDisplayText(node, index > 0 && value === (previous ? relativeDate(previous, current.nowDate) : '') ? '' : value);
    }));
    prev = label;
    wrap.appendChild(row);
    return wrap;
  });
}

// A dated section: all its rows on the chronological rail, defaulting to
// the week ahead and at least a few rows either side of now; the rest
// expands from either end ('+N earlier' / '+N later'), each direction
// recorded on the heading for panel-state replay. A tick on the rail marks
// now between the past and the future.
function appendDatedSection(sections: HTMLElement, title: string, entries: { id: string; stamp: string; timezone?: string }[], opts: RenderOptions): void {
  if (entries.length === 0) return;
  const heading = el('h3', { className: 'related-heading', textContent: title });
  heading.appendChild(el('span', { className: 'heading-count', textContent: String(entries.length) }));
  heading.dataset.section = title;
  sections.appendChild(heading);

  let { from, to } = timelineWindow(entries, opts.nowDate);
  let labels = entries.map((e) => relativeDate(e.stamp, opts.nowDate, e.timezone));
  const lis = entries.map(({ id, stamp, timezone }, i) => {
    const wrap = el('span', { className: 'timeline-row' });
    // The window edge always prints its date, even mid-run — the row that
    // carried it may be folded away.
    wrap.appendChild(bindDisplay(el('span', { className: 'row-when' }), opts, (node, current) => {
      const value = relativeDate(stamp, current.nowDate, timezone);
      const first = heading.dataset.expanded?.includes('past') ? 0 : from;
      const previous = entries[i - 1];
      setDisplayText(node, i !== first && previous && value === relativeDate(previous.stamp, current.nowDate, previous.timezone) ? '' : value);
    }));
    wrap.appendChild(filterTag('action', id, opts));
    if (timezone && stamp.includes('T')) wrap.appendChild(scheduleAnnotation(stamp, timezone, opts));
    // Still-ahead rows carry the now color on their stretch of the rail —
    // split by the full stamp, so today's later times sit with the future.
    const future = stampInstant({ stamp, timezone }) > clockInstant(opts.nowDate);
    return el('li', { className: `related-item${future ? ' timeline-future' : ''}` }, [wrap]);
  });

  const expand = (dir: 'future' | 'past', count: number, reveal: () => void) => {
    if (count === 0) return;
    const more = el('button', { type: 'button', className: 'related-more timeline-more', 'aria-expanded': 'false', 'aria-controls': list.id, 'aria-label': `Show ${count} ${dir === 'future' ? 'later' : 'earlier'} ${title}`, textContent: `+${count} ${dir === 'future' ? 'later' : 'earlier'}` });
    more.dataset.section = title;
    more.dataset.dir = dir;
    more.addEventListener('click', () => {
      const retainFocus = document.activeElement === more;
      const first = dir === 'past' ? lis[0] : lis[to];
      more.setAttribute('aria-expanded', 'true');
      more.remove();
      heading.dataset.expanded = heading.dataset.expanded ? `${heading.dataset.expanded} ${dir}` : dir;
      reveal();
      refreshRevealed(list, opts);
      if (retainFocus) first?.querySelector<HTMLElement>('a, button')?.focus();
    });
    sections.appendChild(more);
  };

  const list = el('ul', { className: 'related-list timeline-list', id: controlId('timeline-list') });
  for (const li of lis.slice(from, to)) list.appendChild(li);
  // The tick sits after the past rows, before the still-ahead's (a
  // date-only stamp counts from its day's start); it never folds (the
  // hidden ends lie strictly beyond it). The CSS keys the tick row's rail
  // split on this adjacency (.timeline-now:has(+ .timeline-future)).
  let nowAt = entries.findIndex((e) => stampInstant(e) > clockInstant(opts.nowDate));
  if (nowAt === -1) nowAt = entries.length;
  nowAt = Math.max(nowAt, from);
  const tick = el('li', { className: 'related-item timeline-now' }, [
    el('span', { className: 'timeline-row' }, [el('span', { className: 'row-when', textContent: 'now' })]),
  ]);
  list.insertBefore(tick, nowAt < to ? lis[nowAt] : null);

  expand('past', from, () => {
    list.prepend(...lis.slice(0, from));
    // The revealed rows may continue their run into the old edge, whose
    // edge-printed date would then repeat mid-run — re-suppress it.
    if (from > 0 && labels[from] === labels[from - 1]) lis[from].querySelector('.row-when')!.textContent = '';
  });
  sections.appendChild(list);
  expand('future', lis.length - to, () => list.append(...lis.slice(to)));
  list.dataset.liveContainer = '';
  bindDisplay(list, opts, (_node, current) => {
    const previouslyVisibleEnd = to;
    const window = timelineWindow(entries, current.nowDate);
    from = Math.min(from, window.from);
    to = Math.max(to, window.to);
    labels = entries.map(e => relativeDate(e.stamp, current.nowDate, e.timezone));
    const start = heading.dataset.expanded?.includes('past') ? 0 : from;
    const end = heading.dataset.expanded?.includes('future') ? lis.length : to;
    for (let i = start; i < end; i++) {
      if (lis[i].parentElement !== list) {
        const next = lis.slice(i + 1).find(row => row.parentElement === list) ?? null;
        list.insertBefore(lis[i], next);
        refreshRevealed(lis[i], current);
      }
      lis[i].classList.toggle('timeline-future', stampInstant(entries[i]) > clockInstant(current.nowDate));
    }
    const next = lis.slice(start, end).find((_, i) => stampInstant(entries[start + i]) > clockInstant(current.nowDate)) ?? null;
    moveDisplayNode(tick, next, list, current.liveDurationMs ?? 0);
    for (const button of Array.from(sections.querySelectorAll<HTMLElement>('button[data-dir]'))) {
      if (button.dataset.section !== title) continue;
      const count = button.dataset.dir === 'past' ? from : lis.length - to;
      if (count === 0 && document.activeElement === button) {
        const revealed = lis[button.dataset.dir === 'past' ? from : previouslyVisibleEnd];
        revealed?.querySelector<HTMLElement>('a, button')?.focus({ preventScroll: true });
      }
      button.hidden = count === 0;
      setDisplayText(button, `+${count} ${button.dataset.dir === 'past' ? 'earlier' : 'later'}`);
      button.setAttribute('aria-label', `Show ${count} ${button.dataset.dir === 'past' ? 'earlier' : 'later'} ${title}`);
    }
  });
}

// The open-work sections every scope's panel shares: Scheduled on the dated
// rail with the now tick and week-ahead window; Backlog by last update,
// longest-quiet first — going quiet attracts attention — folding its
// freshest rows instead of its tail. Deadline facts do not regroup actions.
function appendOpenActionSections(sections: HTMLElement, actions: OpenActionGroups, opts: RenderOptions): HTMLElement {
  const container = el('div');
  sections.appendChild(container);
  sections = container;
  appendDatedSection(sections, 'Scheduled', actions.scheduled.map((a) => ({ id: a.id, stamp: a.scheduled, timezone: a.timezone })), opts);
  appendSection(sections, 'Backlog', timelineRows(actions.backlog.map((a) =>
    ({ stamp: a.updated, row: filterTag('action', a.id, opts) })), opts), 'timeline-list', true, 'later');
  for (const issue of actions.issues ?? []) sections.appendChild(el('p', { textContent: issue }));
  if (actions.loadMore) {
    const more = el('button', { type: 'button', className: 'related-more', textContent: 'Load more recurrence history' });
    more.addEventListener('click', async () => {
      more.disabled = true;
      try {
        const next = await actions.loadMore!();
        if (!container.isConnected) return;
        const expanded = [...container.querySelectorAll<HTMLElement>('.related-heading[data-expanded]')].map(heading => ({ section: heading.dataset.section, dirs: heading.dataset.expanded!.split(' ') }));
        const focused = document.activeElement === more;
        const scroller = container.closest<HTMLElement>('#side-panel-body'), scrollTop = scroller?.scrollTop;
        const replacement = appendOpenActionSections(container.parentElement!, next, opts);
        container.replaceWith(replacement);
        for (const { section, dirs } of expanded) for (const dir of dirs) {
          [...replacement.querySelectorAll<HTMLButtonElement>('button[data-section][data-dir]')].find(button => button.dataset.section === section && button.dataset.dir === dir)?.click();
        }
        if (scroller && scrollTop !== undefined) scroller.scrollTop = scrollTop;
        if (focused) replacement.querySelector<HTMLElement>('button:not([hidden]), a')?.focus({ preventScroll: true });
      }
      catch { more.disabled = false; more.textContent = 'Retry loading recurrence history'; }
    });
    sections.appendChild(more);
  }
  return container;
}

// The Assets section: linked files on the rail, most recently linked first;
// a body-only link has no linking entry and rides undated at the tail.
function appendAssetSection(sections: HTMLElement, assets: { path: string; title: string; updated?: string }[], opts: RenderOptions): void {
  appendSection(sections, 'Assets', timelineRows(assets.map((a) =>
    ({ stamp: a.updated, row: renderAssetRow({ path: a.path, title: a.title }, opts) })), opts), 'timeline-list', true);
}

// The scope's counts for the stats row: open/total pairs for the lifecycle
// kinds it relates to, a bare count for entries. Zero is a stat, never
// hidden; a scope omits only the kinds it has no notion of (an action
// counts no actions — the pills carry its own state).
export interface ScopeStats {
  projects?: { open: number; total: number };
  actions?: { open: number; total: number };
  entries: number;
}

// The one muted facts line closing the header below the description —
// reading as text, it belongs with the prose: the stats — icon-and-count
// pairs, the type icon in its full color, the count in the mono face — then
// `updated <distance> ago` trailing them in the text face, the one
// time-since fact a summary states (absent when no entry mentions the
// entity; the pills above stay pure status). Informational only, the
// sections below navigate. Each pair spells itself out on hover.
export function renderFactsLine(stats: ScopeStats, updated: string | undefined, opts: RenderOptions): HTMLElement {
  const row = el('div', { className: 'summary-facts' });
  const pair = (type: 'project' | 'action' | 'entry', text: string, label: string) => {
    const item = el('span', { className: 'summary-stat', title: label });
    const icon = el('span', { className: `stat-icon icon-${type}` });
    setIcon(icon, type, undefined, ICON_SIZE.stat);
    item.append(icon, el('span', { className: 'stat-count', textContent: text }));
    row.appendChild(item);
  };
  const openTotal = (type: 'project' | 'action', kind: string, c: { open: number; total: number }) =>
    pair(type, `${c.open}/${c.total}`, `${c.open} of ${c.total} ${c.total === 1 ? kind : `${kind}s`} open`);
  if (stats.projects) openTotal('project', 'project', stats.projects);
  if (stats.actions) openTotal('action', 'action', stats.actions);
  pair('entry', String(stats.entries), `${stats.entries} ${stats.entries === 1 ? 'entry' : 'entries'}`);
  if (updated) row.appendChild(bindDisplay(el('span', { className: 'facts-updated' }), opts, (node, current) => setDisplayText(node, `updated ${ago(updated, current.nowDate)}`)));
  return row;
}

// Summary context and related sections; native headers are omitted when
// the Context panel supplies Essentials.
function renderSummary(
  type: 'project' | 'action',
  name: string,
  state: TitleIconState,
  pills: () => HTMLElement,
  description: string | undefined,
  opts: RenderOptions,
  updated: string | undefined,
  stats: ScopeStats,
  sections: HTMLElement,
  onOpenDetail: () => void,
): HTMLElement {
  const container = el('div', { className: `entity-view ${type}-summary` });
  if (!opts.omitContextHeader) {
    container.appendChild(renderEntityTitle(type, name, { state, opts, onOpenDetail, href: opts.routeHref(buildRoute({ filter: opts.activeFilter, doc: { kind: 'detail' } })) }));
    container.appendChild(pills());
    if (description) container.appendChild(el('p', { className: 'summary-description', textContent: description }));
    container.appendChild(renderFactsLine(stats, updated, opts));
  }
  container.appendChild(sections);
  return container;
}

// A filtered scope's panel data — the instance panel's live-state sections
// scoped to the entity, plus the sections only it has. Closed and resolved
// work reads in the filtered flow and the detail's census, never here. The
// scope's project rows stay off the rail — a short, near-static list has no
// temporal story to draw — so they carry ids only, most recently active
// first.
export interface ProjectSummaryData {
  // The project's open actions (co-occurrence), grouped by date kind.
  actions: OpenActionGroups;
  // The explicit related_projects, both directions; the link's description
  // and direction read in the detail's hierarchy tree, not in the rows.
  related: string[];
  // Files linked from the project's entries or body, most recently linked
  // first.
  assets: { path: string; title: string; updated?: string }[];
  // The latest entry mentioning the project — the updated line.
  updated?: string;
  // Related projects and co-occurring actions open/total, entries mentioning
  // the project.
  stats: ScopeStats;
}

export function renderProjectSummary(
  project: Project,
  description: string | undefined,
  opts: RenderOptions,
  data: ProjectSummaryData,
  onOpenDetail: () => void,
): HTMLElement {
  const fm = project.frontMatter;
  const sections = el('div', { className: 'entity-related' });
  appendOpenActionSections(sections, data.actions, opts);
  appendSection(sections, 'Related projects', data.related.map((id) => filterTag('project', id, opts)), undefined, true);
  appendAssetSection(sections, data.assets, opts);
  return renderSummary('project', fm.name, projectIconState(projectMarks(fm)), () => statusPills('project', () => projectPills(fm), opts), description,
    opts, data.updated, data.stats, sections, onOpenDetail);
}

export interface ActionSummaryData {
  projected?: boolean;
  // Co-occurring projects, most recently active first.
  projects: string[];
  assets: { path: string; title: string; updated?: string }[];
  updated?: string;
  // Co-occurring projects open/total and entries mentioning the action.
  stats: ScopeStats;
}

export function renderActionSummary(
  action: Action,
  description: string | undefined,
  opts: RenderOptions,
  data: ActionSummaryData,
  onOpenDetail: () => void,
): HTMLElement {
  const fm = action.frontMatter;
  const sections = el('div', { className: 'entity-related' });
  appendSection(sections, 'Projects', data.projects.map((id) => filterTag('project', id, opts)), undefined, true);
  appendAssetSection(sections, data.assets, opts);
  return renderSummary('action', fm.name, current => actionIconState(actionMarks(fm, current.nowDate)), () => statusPills('action', current => actionStatusPills(fm, current.nowDate, data.projected), opts), description,
    opts, data.updated, data.stats, sections, onOpenDetail);
}

// What the instance summary shows: the open work, grouped and ordered by
// what needs attention (see src/instance.ts for the grouping).
export interface InstanceSummaryData {
  // Open projects, most recently active first, with the latest entry's
  // stamp (absent when no entry mentions the project).
  projects: { id: string; updated?: string }[];
  actions: OpenActionGroups;
  // Every asset linked from any entry, most recently linked first, dated by
  // the latest entry linking it.
  assets: { path: string; updated: string }[];
  // The instance's newest entry, for the updated line; absent when there
  // are no entries.
  latest?: string;
  // Instance-wide: all projects and actions open/total, all entries.
  stats: ScopeStats;
}

// The instance summary — the side panel of the unfiltered flow: the manifest's
// name and description, then the instance's current state — open projects by
// recent activity, the shared open-work sections, and the linked assets.
// Project rows read reverse chronologically by their last update — latest
// first, like the flow.
export function renderInstanceSummary(
  manifest: Manifest,
  opts: RenderOptions,
  data: InstanceSummaryData,
  onOpenDetail: () => void,
): HTMLElement {
  const container = el('div', { className: 'entity-view instance-summary' });
  if (!opts.omitContextHeader) {
    container.appendChild(renderEntityTitle('instance', manifest.name ?? manifest.id, { state: 'active', onOpenDetail, href: opts.routeHref(buildRoute({ filter: null, doc: { kind: 'detail' } })) }));
    if (manifest.description) container.appendChild(el('p', { className: 'summary-description', textContent: manifest.description }));
    container.appendChild(renderFactsLine(data.stats, data.latest, opts));
  }

  const sections = el('div', { className: 'entity-related' });
  appendSection(sections, 'Open projects', timelineRows(data.projects.map((p) =>
    ({ stamp: p.updated, row: filterTag('project', p.id, opts) })), opts), 'timeline-list', true);
  appendOpenActionSections(sections, data.actions, opts);
  appendAssetSection(sections, data.assets.map((a) =>
    ({ path: a.path, title: assetDisplayName(a.path), updated: a.updated })), opts);
  container.appendChild(sections);
  return container;
}

// A small open-arrow, deliberately unlike the boxy type badges — two similar
// glyphs bracketing the name read as a symmetric pair; an arrow reads as the
// action it is.
const OPEN_DETAIL_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 7h10v10"/><path d="M7 17 17 7"/></svg>';

// Title with a type icon in front — colored by type so the entity kind reads
// at a glance without a labeled header, and drawn in the entity's state: a
// done action's ring ticked, an ended project's ribbon filled, the open
// instance's notebook half open. A state read from the display options
// repaints with them, so a clock-driven state (a slipped action) stays
// current. With `onOpenDetail` the whole title — icon and name — is one
// control opening the scope's record in the reader, a muted open-arrow (↗)
// trailing the name as the affordance, superscript like an external-link
// marker: the control is the identity it opens, keeping content rows free of
// controls. The arrow rides the last word inline, so it follows a wrapped
// title naturally.
type TitleIconState = string | ((current: RenderOptions) => string);
function renderEntityTitle(
  type: IconType,
  name: string,
  { state, opts, onOpenDetail, href }: { state?: TitleIconState; opts?: RenderOptions; onOpenDetail?: () => void; href?: string } = {},
): HTMLElement {
  const title = el('h2', { className: 'entity-title' });
  const icon = el('span', { className: `entity-title-icon icon-${type}`, title: type });
  if (typeof state === 'function') bindDisplay(icon, opts!, (node, current) => setReferenceIcon(node, iconKind(type), state(current), REFERENCE_ICON_SIZE.title));
  else setIcon(icon, type, state, REFERENCE_ICON_SIZE.title);
  const label = el('span', { className: 'entity-title-label', textContent: name });
  if (onOpenDetail) {
    const btn = el('a', { className: 'title-open', href: href!, title: 'Open details', 'aria-label': `Open details for ${name}` });
    const arrow = el('span', { className: 'title-detail', 'aria-hidden': 'true' });
    arrow.innerHTML = OPEN_DETAIL_ICON; // hardcoded SVG only — never user data
    label.appendChild(arrow);
    btn.append(icon, label);
    wireNavigationLink(btn, onOpenDetail);
    title.appendChild(btn);
  } else {
    title.append(icon, label);
  }
  return title;
}

// A field's optional `mono` flag marks a code-like value (an id, a version,
// a config entry) — rendered in the mono face; prose and dates stay in the
// text face.
export type FieldValue = string | ((opts: RenderOptions) => string);
function renderFields(pairs: [string, FieldValue | HTMLElement, boolean?][], opts?: RenderOptions): HTMLElement {
  const fields = el('dl', { className: 'detail-fields' });
  for (const [dt, dd, mono] of pairs) {
    fields.appendChild(el('dt', { textContent: dt }));
    const value = el('dd', { className: mono ? 'field-mono' : '' });
    if (typeof dd === 'string') value.textContent = dd;
    else if (typeof dd === 'function') bindDisplay(value, opts!, (node, current) => setDisplayText(node, dd(current)));
    else value.appendChild(dd);
    fields.appendChild(value);
  }
  return fields;
}

// The detail views render the complete record: the authored index
// description (the panel summary's line), every front matter field (absent
// fields omitted, the id leading them, dates via formatStamp), then the
// body. `name` is the title and `resolution` the status pills — each datum
// appears exactly once. A project's related_projects render as its place in
// the hierarchy — a tree, so position carries the link direction.
// Actions grouped by state, index order, with index descriptions — the
// census shape the instance and project details share.
export type ActionCensus = Record<'open' | 'done' | 'cancelled', { id: string; description?: string }[]>;

// The census as foldable sections, empty groups omitted; the resolved
// groups start folded, their counts still readable.
function appendActionCensus(container: HTMLElement, actions: ActionCensus, opts: RenderOptions): void {
  const groups: [keyof ActionCensus, string, boolean][] = [
    ['open', 'Open actions', true],
    ['done', 'Done actions', false],
    ['cancelled', 'Cancelled actions', false],
  ];
  for (const [key, title, open] of groups) {
    const items = actions[key];
    if (items.length === 0) continue;
    container.appendChild(renderFoldSection(title, items.length, open,
      relatedList(items.map((a) => renderTagRow('action', a.id, a.description, opts)))));
  }
}

// The derived record on a project detail: its action census and its stats.
export interface ProjectDetailData {
  actions: ActionCensus;
  stats: [string, FieldValue][];
}

export function renderProjectDetail(id: string, project: Project, description: string | undefined, opts: RenderOptions, hierarchy: HierarchyNode[], data: ProjectDetailData): HTMLElement {
  const container = el('div', { className: 'entity-view entity-detail' });
  const fm = project.frontMatter;
  if (!opts.omitContextHeader) {
    container.appendChild(renderEntityTitle('project', fm.name, { state: projectIconState(projectMarks(fm)) }));
    container.appendChild(statusPills('project', () => projectPills(fm), opts));
    if (description) container.appendChild(el('p', { className: 'summary-description', textContent: description }));
  }

  const fields: [string, FieldValue, boolean?][] = [['ID', id, true], ['Created', current => formatStamp(fm.created, current)]];
  if (fm.ended) fields.push(['Ended', current => formatStamp(fm.ended!, current)]);
  container.appendChild(renderFields(fields, opts));

  const derived = el('div', { className: 'entity-related' });
  if (hierarchy.length) {
    derived.appendChild(el('h3', { className: 'related-heading', textContent: 'Project hierarchy' }));
    derived.appendChild(renderHierarchyList(hierarchy, opts));
  }
  appendActionCensus(derived, data.actions, opts);
  derived.appendChild(renderFoldSection('Stats', null, true, renderFields(data.stats, opts)));
  container.appendChild(derived);

  if (project.body) container.appendChild(detailBody(project.body, opts, entityFilePath('project', id)));
  return container;
}

export function renderActionDetail(id: string, action: Action, description: string | undefined, opts: RenderOptions, stats: [string, FieldValue][]): HTMLElement {
  const container = el('div', { className: 'entity-view entity-detail' });
  const fm = action.frontMatter;
  if (!opts.omitContextHeader) {
    container.appendChild(renderEntityTitle('action', fm.name, { state: current => actionIconState(actionMarks(fm, current.nowDate)), opts }));
    container.appendChild(statusPills('action', current => actionStatusPills(fm, current.nowDate, id.startsWith('~')), opts));
    if (description) container.appendChild(el('p', { className: 'summary-description', textContent: description }));
  }

  const fields: [string, FieldValue | HTMLElement, boolean?][] = id.startsWith('~') ? [] : [['ID', id, true], ['Created', current => formatStamp(fm.created!, current)]];
  if (fm.occurrence) { fields.push(['Template', fm.occurrence.template], ['Original occurrence', current => formatScheduledStamp(fm.occurrence!.original, fm.occurrence!.timezone, current)]); }
  for (const schedule of Array.isArray(fm.recurrence) ? fm.recurrence : []) {
    if (schedule && typeof schedule.dtstart === 'string' && typeof schedule.rrule === 'string') fields.push(['Recurrence', current => `${formatScheduledStamp(schedule.dtstart, schedule.timezone, current)} · ${schedule.rrule}`]);
  }
  if (fm.scheduled) {
    fields.push(['Scheduled', current => formatScheduledStamp(fm.scheduled!, fm.timezone, current)]);
  }
  if (fm.duration) fields.push(['Duration', fm.duration]);
  if (fm.calendar) fields.push(['Calendar', fm.calendar_account ? `${fm.calendar} (${fm.calendar_account})` : fm.calendar]);
  const savedLocation: unknown = fm.location;
  if (savedLocation !== undefined) {
    if (typeof savedLocation === 'string') {
      const location = parseLocationHandle(savedLocation);
      fields.push(['Location', location ? locationChip(location, savedLocation) : savedLocation]);
    } else {
      let text = '[Invalid location value]';
      try { text = JSON.stringify(savedLocation) ?? text; } catch { /* Keep malformed source readable without mounting it. */ }
      fields.push(['Location', text]);
    }
  }
  if (fm.deadline) fields.push(['Deadline', current => formatStamp(fm.deadline!, current)]);
  container.appendChild(renderFields(fields, opts));

  const derived = el('div', { className: 'entity-related' });
  derived.appendChild(renderFoldSection('Stats', null, true, renderFields(stats, opts)));
  container.appendChild(derived);

  if (action.body) container.appendChild(detailBody(action.body, opts, entityFilePath('action', id.startsWith('~') ? action.frontMatter.occurrence!.template : id)));
  return container;
}

// The instance's full census, shown on its detail — everything there is,
// including closed and resolved work.
export interface InstanceDetailData {
  // The whole hierarchy forest, every project on it.
  projects: HierarchyNode[];
  // All actions by state.
  actions: ActionCensus;
  // Instance-wide numbers, label/value pairs.
  stats: [string, FieldValue][];
}

// A foldable detail section: a related-style heading that discloses its
// content, the count (when given) staying readable while folded. Native
// <details>, so keyboard and a11y come free.
function renderFoldSection(title: string, count: number | null, open: boolean, content: HTMLElement): HTMLElement {
  const details = el('details', { className: 'detail-section' });
  if (open) details.setAttribute('open', '');
  const summary = el('summary', { className: 'related-heading', textContent: title });
  if (count != null) summary.appendChild(el('span', { className: 'heading-count', textContent: String(count) }));
  details.appendChild(summary);
  details.appendChild(content);
  return details;
}

function relatedList(rows: HTMLElement[]): HTMLElement {
  const list = el('ul', { className: 'related-list' });
  appendRelatedItems(list, rows);
  return list;
}

// The instance detail: the manifest's complete record — `name` is the title,
// `description` the summary line beneath it, the other front matter fields
// following (the id leading them, config keys under their `config.` path) —
// then the full census in foldable sections (resolved actions start folded;
// their counts still read), and the free-form body (the user-authored agent
// instructions).
export function renderInstanceDetail(
  manifest: Manifest,
  body: string,
  opts: RenderOptions,
  data: InstanceDetailData,
): HTMLElement {
  const container = el('div', { className: 'entity-view entity-detail' });
  if (!opts.omitContextHeader) {
    container.appendChild(renderEntityTitle('instance', manifest.name ?? manifest.id, { state: 'active' }));
    if (manifest.description) container.appendChild(el('p', { className: 'summary-description', textContent: manifest.description }));
  }

  const fields: [string, FieldValue, boolean?][] = [['ID', manifest.id, true]];
  if (manifest.version) fields.push(['Version', manifest.version, true]);
  for (const [key, value] of Object.entries(manifest.config ?? {})) {
    fields.push([`config.${key}`, String(value), true]);
  }
  container.appendChild(renderFields(fields, opts));

  const census = el('div', { className: 'entity-related' });
  // Distinct projects, not rows — a project reached twice repeats as a leaf.
  const ids = new Set<string>();
  const collect = (nodes: HierarchyNode[]) => nodes.forEach((n) => { ids.add(n.id); collect(n.children); });
  collect(data.projects);
  if (data.projects.length) {
    census.appendChild(renderFoldSection('Projects', ids.size, true,
      renderHierarchyList(data.projects, opts)));
  }
  appendActionCensus(census, data.actions, opts);
  census.appendChild(renderFoldSection('Stats', null, true, renderFields(data.stats, opts)));
  container.appendChild(census);

  if (body) container.appendChild(detailBody(body, opts, 'aside.md', 'file'));
  return container;
}

// A list reference with an optional muted description.
function renderTagRow(
  type: 'project' | 'action' | 'entry',
  id: string,
  description: string | undefined,
  opts: RenderOptions,
): HTMLElement {
  const row = filterTag(type, id, opts);
  row.classList.add('related-row');
  if (description) {
    const label = row.querySelector<HTMLElement>(':scope > .tag-text')!;
    const copy = el('span', { className: 'ref-row-copy' });
    label.replaceWith(copy);
    copy.append(label, el('span', { className: 'related-desc', textContent: ` — ${description}` }));
  }
  return row;
}

// Wrap each row in the <li> shared by every related list.
function appendRelatedItems(list: HTMLElement, items: HTMLElement[]): void {
  for (const item of items) list.appendChild(el('li', { className: 'related-item' }, [item]));
  refreshRevealed(list);
}

// The project hierarchy as nested related lists: ancestor paths above the
// open project, its descendant subtree below. Rows are the usual clickable
// references — the open project carries selection — with its declared
// description following the name.
function renderHierarchyList(nodes: HierarchyNode[], opts: RenderOptions): HTMLElement {
  const list = el('ul', { className: 'related-list hierarchy-list' });
  for (const node of nodes) {
    const item = el('li', { className: 'related-item' }, [renderTagRow('project', node.id, node.description, opts)]);
    if (node.children.length) item.appendChild(renderHierarchyList(node.children, opts));
    list.appendChild(item);
  }
  return list;
}

// A titled list of related rows, shared by the summary and document views.
function renderRelatedList(title: string, rows: HTMLElement[]): HTMLElement {
  const container = el('div', { className: 'entity-related' });
  container.appendChild(el('h3', { className: 'related-heading', textContent: title }));
  container.appendChild(relatedList(rows));
  return container;
}

// A titled list of rows appended to `container`; empty sections are omitted.
// Long lists collapse behind a fold hiding the given array's tail — keeping
// one busy section from burying the others. `tail` names the hidden end:
// "+N earlier" on a reverse-chrono list (the store's Relations guarantee —
// the tail is the older rows), "+N later" on the one stalest-first list
// (the Backlog sections, whose tail is the freshest). A click
// reveals the next BATCH rows, the button's count ticking down until the
// tail is out — an enormous list never pastes in whole. The heading and the
// fold button both carry data-section so the app can find a section's fold
// control by title and replay its expanded state when navigation restores
// the panel; the heading records the reveal count (data-section stays the
// bare title even when the heading shows a count).
function appendSection(container: HTMLElement, title: string, items: HTMLElement[], listClass?: string, count = false, tail: 'earlier' | 'later' = 'earlier'): void {
  const VISIBLE = 8;
  const BATCH = 20;
  if (items.length === 0) return;
  const heading = el('h3', { className: 'related-heading', textContent: title });
  if (count) heading.appendChild(el('span', { className: 'heading-count', textContent: String(items.length) }));
  heading.dataset.section = title;
  container.appendChild(heading);
  const list = el('ul', { className: listClass ? `related-list ${listClass}` : 'related-list', id: controlId('related-list') });
  appendRelatedItems(list, items.slice(0, VISIBLE));
  container.appendChild(list);
  if (items.length > VISIBLE) {
    let shown = VISIBLE;
    const more = el('button', { type: 'button', className: `related-more${listClass ? ' timeline-more' : ''}`, 'aria-expanded': 'false', 'aria-controls': list.id, 'aria-label': `Show more ${title}, ${items.length - VISIBLE} ${tail} remaining`, textContent: `+${items.length - VISIBLE} ${tail}` });
    more.dataset.section = title;
    more.addEventListener('click', () => {
      const retainFocus = document.activeElement === more;
      const first = items[shown];
      more.setAttribute('aria-expanded', 'true');
      appendRelatedItems(list, items.slice(shown, shown + BATCH));
      shown += BATCH;
      heading.dataset.expanded = String(Number(heading.dataset.expanded ?? '0') + 1);
      if (shown >= items.length) {
        more.remove();
      } else {
        more.textContent = `+${items.length - shown} ${tail}`;
        more.setAttribute('aria-label', `Show more ${title}, ${items.length - shown} ${tail} remaining`);
      }
      if (retainFocus) (first.matches('a, button') ? first : first.querySelector<HTMLElement>('a, button'))?.focus();
    });
    container.appendChild(more);
  }
}

// An asset row — file icon and link title, opening the reader; shared by the
// related lists and the instance summary's Assets timeline.
function renderAssetRow(asset: AssetLink, opts: RenderOptions): HTMLElement {
  const row = el('a', { className: 'related-row asset-row ref-row ref-row-asset', title: asset.path, href: opts.routeHref(buildRoute({ filter: opts.activeFilter, doc: { kind: 'asset', path: asset.path } })) });
  row.dataset.refHover = `asset:${asset.path}`;
  setIcon(row, 'asset', fileIconState(asset.path), REFERENCE_ICON_SIZE.row);
  row.appendChild(el('span', { className: 'asset-row-title tag-text', textContent: asset.title }));
  wireNavigationLink(row, () => opts.onAssetClick(asset.path));
  return row;
}

// The entry detail's links as plain lists — the tags all share the entry's
// own moment, so no rail dates them.
function renderRelatedSections(rel: EntityRelations, opts: RenderOptions): HTMLElement {
  const container = el('div', { className: 'entity-related' });
  appendSection(container, 'Projects', (rel.projects ?? []).map((id) => filterTag('project', id, opts)));
  appendSection(container, 'Actions', (rel.actions ?? []).map((id) => filterTag('action', id, opts)));
  appendSection(container, 'Assets', (rel.assets ?? []).map((asset) => renderAssetRow(asset, opts)));
  return container;
}

// The entry detail page: an entry's full content plus its links. Reached by
// the entry detail URL — in-app entry references jump in the flow instead.
export function renderEntryDetail(entry: Entry, opts: RenderOptions, rel?: EntityRelations): HTMLElement {
  const container = el('div', { className: 'entity-view entry-detail' });
  if (!opts.omitContextHeader) {
    const title = renderEntityTitle('entry', opts.resolveName('entry', entry.meta.created));
    bindDisplay(title.querySelector<HTMLElement>('.entity-title-label')!, opts, (node, current) => setDisplayText(node, current.resolveName('entry', entry.meta.created)));
    container.appendChild(title);
  }
  container.appendChild(detailBody(entry.content, opts, weekFilePath(entry.weekFile), 'entry'));
  if (rel) container.appendChild(renderRelatedSections(rel, opts));
  return container;
}

// The reader payload for an asset, resolved by the caller: media kinds carry a
// URL to embed, markdown/text carry the file's content, binary carries a URL to
// download (or null when the source can't address it).
export type AssetContent =
  | { kind: 'markdown' | 'text'; text: string }
  | { kind: 'image' | 'pdf' | 'audio' | 'video' | 'webpage'; url: string }
  | { kind: 'webpage'; text: string }
  | { kind: 'binary'; url: string | null };

export interface ArtifactRelations {
  projects: string[];
  actions: string[];
  backlinks: string[];
}

// Full-page HTML keeps the renderer-owned preview frame mounted on its own.
// Its native identity and context can be mounted in the control interface's
// inspector without copying the iframe or its query capability.
const readerMetadata = new WeakMap<HTMLElement, HTMLElement>();

export function readerDetails(page: HTMLElement): HTMLElement | undefined {
  return readerMetadata.get(page);
}

function fullPageHtml(preview: HTMLElement, details: HTMLElement): HTMLElement {
  const page = el('div', { className: 'html-page' });
  page.dataset.readerPresentation = 'html';
  page.appendChild(preview);
  readerMetadata.set(page, details);
  return page;
}

function artifactBacklink(handle: string, opts: RenderOptions): HTMLElement {
  const artifact = parseArtifactHandle(handle);
  if (artifact) {
    return artifactLink(artifact.id, artifact.filename, opts, undefined, 'row');
  }
  const target = parseResourceUrl(handle)?.target;
  if (!target || (target.kind !== 'project' && target.kind !== 'action' && target.kind !== 'entry')) return el('span', { textContent: handle });
  const { kind: type, id } = target;
  const anchor = refChip(type, id, opts, `ref-row ref-row-${type}`);
  anchor.title = handle;
  return anchor;
}

// Artifacts use the file reader: Markdown content or a sole attachment,
// with stable identity and the references that provide its context.
export function renderArtifactDetail(
  id: string,
  artifact: Artifact,
  description: string | undefined,
  opts: RenderOptions,
  relations: ArtifactRelations = { projects: [], actions: [], backlinks: [] },
  content?: AssetContent,
  filename?: string,
): HTMLElement {
  const container = el('div', { className: 'entity-view asset-detail artifact-detail' });
  if (!opts.omitContextHeader) container.appendChild(renderEntityTitle('artifact', filename ?? artifact.frontMatter.name, { state: artifactIconState(artifact, filename) }));
  if (filename) {
    const parent = el('div', { className: 'artifact-parent' });
    parent.appendChild(artifactLink(id, undefined, opts, artifact.frontMatter.name));
    container.appendChild(parent);
  }
  container.appendChild(el('div', { className: 'asset-path', textContent: artifactHandle(id, filename) }));
  if (!opts.omitContextHeader && !filename && description) {
    container.appendChild(el('p', { className: 'summary-description', textContent: description }));
  }

  const target = filename ?? artifactContentFilename(artifact);
  let preview: HTMLElement | undefined;
  if (target && content) {
    preview = renderAssetBody(artifactAttachmentRelativePath(id, target), content, opts, true);
    container.appendChild(preview);
  } else {
    container.appendChild(detailBody(artifact.body, opts, artifactRecordPath(id)));
  }

  const related = el('div', { className: 'entity-related' });
  if (!filename) {
    appendSection(related, 'Attachments', (artifact.frontMatter.attachments ?? [])
      .map((attachment) => artifactLink(id, attachment, opts, undefined, 'row')));
  }
  appendSection(related, 'Projects', relations.projects.map((project) => filterTag('project', project, opts)));
  appendSection(related, 'Actions', relations.actions.map((action) => filterTag('action', action, opts)));
  appendSection(related, 'Linked from', relations.backlinks.map((handle) => artifactBacklink(handle, opts)));
  container.appendChild(related);
  if (preview && content?.kind === 'webpage') return fullPageHtml(preview, container);
  return container;
}

// An asset is a plain file — its body is embedded, markdown-rendered, or shown
// verbatim per its kind, with the entries that link to it listed for context.
export function renderAssetDetail(
  path: string,
  content: AssetContent,
  opts: RenderOptions,
  linkedFrom: { id: string; description?: string }[],
): HTMLElement {
  const container = el('div', { className: 'entity-view asset-detail' });
  if (!opts.omitContextHeader) container.appendChild(renderEntityTitle('asset', assetDisplayName(path), { state: fileIconState(path) }));
  container.appendChild(el('div', { className: 'asset-path', textContent: path }));
  const preview = renderAssetBody(path, content, opts);
  container.appendChild(preview);

  if (linkedFrom.length > 0) {
    container.appendChild(renderRelatedList('Linked from',
      linkedFrom.map((entry) => renderTagRow('entry', entry.id, entry.description, opts))));
  }

  return content.kind === 'webpage' ? fullPageHtml(preview, container) : container;
}

function renderAssetBody(path: string, content: AssetContent, opts: RenderOptions, stripFrontMatter = false): HTMLElement {
  const name = assetDisplayName(path);
  const watchMedia = <T extends HTMLElement>(media: T, kind: string): T => {
    media.addEventListener('error', () => {
      const error = kind === 'audio' || kind === 'video' ? (media as unknown as HTMLMediaElement).error : null;
      const reason = error ? ({ 1: 'playback was aborted', 2: 'media could not load', 3: 'media could not be decoded', 4: 'media format is unsupported' }[error.code] ?? 'media preview failed')
        : `${kind} could not load or be decoded`;
      opts.onMediaError?.(path, new Error(`Could not preview ${path}: ${reason}`), media);
    }, { once: true });
    return media;
  };
  switch (content.kind) {
    case 'markdown':
      return detailBody(stripFrontMatter ? splitFrontMatter(content.text).body : content.text, opts, path, 'file');
    case 'text': {
      const pre = el('pre', { className: 'asset-plain detail-body' });
      pre.appendChild(el('code', { textContent: content.text }));
      return pre;
    }
    case 'image':
      return watchMedia(el('img', { className: 'asset-media detail-body', src: content.url, alt: name, loading: 'lazy' }), 'image');
    case 'video':
      return watchMedia(el('video', { className: 'asset-media detail-body', src: content.url, controls: '' }), 'video');
    case 'audio':
      return watchMedia(el('audio', { className: 'asset-media asset-audio detail-body', src: content.url, controls: '' }), 'audio');
    case 'pdf':
      return watchMedia(el('iframe', { className: 'asset-media asset-pdf detail-body', src: content.url, title: name }), 'PDF');
    case 'webpage': {
      const frame = webpageFrame(name, path);
      frame.classList.add('detail-body');
      if ('url' in content) frame.src = content.url;
      else frame.srcdoc = content.text;
      opts.onWebpageReady?.(frame);
      return frame;
    }
    case 'binary': {
      const wrap = el('div', { className: 'asset-binary detail-body' });
      wrap.appendChild(el('p', { textContent: 'This file can’t be previewed.' }));
      if (content.url) {
        wrap.appendChild(el('a', {
          className: 'asset-download', href: content.url, download: path.split('/').pop() ?? name, target: '_blank', rel: 'noopener',
          textContent: 'Download file',
        }));
      }
      return wrap;
    }
  }
}
