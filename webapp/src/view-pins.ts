import type { WebappSidebarItem, WebappSidebarSection } from '../../cli/src/core/types';
import { assertArtifactId, assertAttachmentFilename } from '../../cli/src/core/artifact-reference';
import { formatResourceUrl, parseResourceUrl } from '../../cli/src/core/resource-url';
import { buildRoute, parseRoute, type ViewState } from './route';
import { entityResourceTarget, resourceView } from './resource-navigation';
import { dateHandle, parseDateHandle } from './date-reference';
import { canonicalEntrySource } from './entry-source-reference';

// Native timeline bookmarks can also contain a composed browser route.
function nativeView(target: string, instance: string): ViewState {
  const match = /^aside:(?:\/\/([^/]+))?\/(.*)$/.exec(target);
  if (!match) throw new Error('Unsupported sidebar target.');
  if (match[1] && match[1] !== instance) throw new Error('This sidebar target belongs to another instance.');
  const route = match[2];
  const view = parseRoute(route);
  if (buildRoute(view) !== route) throw new Error('Invalid native sidebar target.');
  return view;
}

export function sidebarView(item: WebappSidebarItem, instance: string): ViewState {
  const target = (item.timeline ?? item.entity)!;
  const empty: ViewState = { filter: null, doc: null };
  const date = parseDateHandle(target);
  if (date && item.timeline !== undefined) return date.end
    ? { ...empty, range: { start: date.start, end: date.end } } : { ...empty, date };

  const reference = parseResourceUrl(target);
  if (reference) {
    if (reference.instance && reference.instance !== instance) throw new Error('This sidebar target belongs to another instance.');
    const { target: resource, query } = reference;
    if (reference.region !== undefined || reference.fragment !== undefined || [...(query?.keys() ?? [])].some(key => !['view', 'source', 'search', 'range', 'order'].includes(key))) {
      throw new Error('Invalid native sidebar target.');
    }
    if (resource.kind === 'artifact') {
      assertArtifactId(resource.id);
      if (resource.filename !== undefined) assertAttachmentFilename(resource.filename);
    }
    const views = query?.getAll('view') ?? [];
    if (views.length < 2 && !views[0] && (resource.kind === 'project' || resource.kind === 'action' || resource.kind === 'entry')) {
      const parameters = new URLSearchParams(query);
      parameters.set('view', item.timeline === undefined ? 'detail' : 'timeline');
      reference.query = parameters;
    }
    const view = resourceView(reference);
    if (item.timeline !== undefined && resource.kind === 'artifact') {
      return { ...empty, source: canonicalEntrySource(formatResourceUrl({ target: resource })) };
    }
    if (item.timeline !== undefined && view.doc) throw new Error('A timeline target must open a flow.');
    if (item.entity !== undefined && !view.doc && view.filter?.type !== 'entry') throw new Error('An entity target must open content.');
    return view;
  }
  if (target.startsWith('aside:')) {
    const view = nativeView(target, instance);
    if (item.timeline !== undefined && view.doc) throw new Error('A timeline target must open a flow.');
    if (item.entity !== undefined && !view.doc && view.filter?.type !== 'entry') throw new Error('An entity target must open content.');
    return view;
  }
  if (item.entity !== undefined || /^(?:#(?:artifact|project|action|entry|date)\/)/.test(target)) throw new Error('Unsupported sidebar target.');
  return { ...empty, search: target };
}

export function viewPin(_instance: string, view: ViewState, label: string): WebappSidebarItem {
  const route = buildRoute(view);
  const focus = view.filter && entityResourceTarget(view.filter);
  const local = focus && focus.kind !== 'occurrence' ? formatResourceUrl({ target: focus }) : undefined;
  if (view.doc) {
    const target = view.doc.kind === 'resource' ? view.doc.target : view.doc.kind === 'detail' ? focus : view.doc;
    const entity = target && (target.kind !== 'occurrence' || view.doc.kind === 'resource') ? formatResourceUrl({ target })
      : target ? `aside:/${buildRoute({ filter: view.filter, doc: { kind: 'detail' } })}`
      : 'aside:/?view=detail';
    return { label, entity };
  }
  if (view.filter?.type === 'entry' && local) return { label, entity: local };
  const layers = [view.source, view.filter, view.search, view.range, view.order].filter(Boolean).length;
  const timeline = layers > 1 || view.order || view.jump || view.filter && !local || view.search?.startsWith('#') || view.search?.startsWith('aside:') ? `aside:/${route}`
    : view.source ?? local
    ?? (view.range ? dateHandle(view.range) : undefined) ?? (view.search || undefined)
    ?? (view.date ? dateHandle(view.date) : 'aside:/');
  return { label, timeline };
}

export function pinMatches(item: WebappSidebarItem, instance: string, view: ViewState): boolean {
  try {
    const expected = sidebarView(item, instance);
    if (item.entity === undefined) return buildRoute(expected) === buildRoute(view);
    const scoped = expected.doc?.kind === 'detail' || expected.filter?.type === 'entry';
    return buildRoute({ filter: scoped ? expected.filter : null, doc: expected.doc })
      === buildRoute({ filter: scoped ? view.filter : null, doc: view.doc });
  }
  catch { return false; }
}

// Pure list transformation. The browser and agent persist the same declaration.
export function setViewPinned(sections: readonly WebappSidebarSection[], instance: string, view: ViewState, label: string, pinned: boolean): WebappSidebarSection[] {
  const next = sections.map(section => ({ ...section, items: section.items.filter(item => pinned || !pinMatches(item, instance, view)) }));
  if (!pinned) return next.filter(section => section.items.length || section.title);
  if (next.some(section => section.items.some(item => pinMatches(item, instance, view)))) return next;
  let section = next.find(section => !section.title);
  if (!section) { section = { items: [] }; next.push(section); }
  section.items.push(viewPin(instance, view, label));
  return next;
}
