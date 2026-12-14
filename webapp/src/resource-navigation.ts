import { resourceHash, type ResourceTarget, type ResourceUrl } from '../../cli/src/core/resource-url';
import { buildRoute, isInspectionTarget, parseRoute, type InspectionTarget, type ViewState } from './route';
import type { EntityRef } from '../lib/types';

export function entityResourceTarget(ref: EntityRef): ResourceTarget {
  if (ref.type === 'action') {
    const occurrence = /^~([^@]+)@(.+)$/.exec(ref.id);
    if (occurrence) return { kind: 'occurrence', templateId: decodeURIComponent(occurrence[1]), original: decodeURIComponent(occurrence[2]) };
  }
  return { kind: ref.type, id: ref.id };
}

// The HTTP route carries browsing state. The Aside path identifies the
// resource independently of a requested view or the browser's current flow.
export function resourceView(reference: ResourceUrl): ViewState {
  const { target, query } = reference;
  const view = reference.region === undefined ? query?.get('view') : 'detail';
  const conditions = query ? parseRoute(`?${query}`) : { filter: null, doc: null };
  for (const key of ['view', 'search', 'source', 'range', 'order'] as const) {
    if (!query?.has(key)) continue;
    if (query.getAll(key).length !== 1 || (key !== 'view' && key !== 'search' && conditions[key] === undefined)) {
      throw new Error(`Invalid ${key} in Aside URL.`);
    }
  }
  if (target.kind === 'project' || target.kind === 'action') {
    return { ...conditions, filter: { type: target.kind, id: target.id }, doc: view === 'timeline' ? null : { kind: 'detail' } };
  }
  if (target.kind === 'entry') {
    return view === 'detail'
      ? { ...conditions, filter: { type: 'entry', id: target.id } }
      : { ...conditions, jump: target.id };
  }
  if (target.kind === 'artifact' || target.kind === 'asset') return { ...conditions, doc: target };
  if (isInspectionTarget(target)) return { ...conditions, doc: { kind: 'resource', target } };
  return { ...conditions, doc: view === 'detail' ? { kind: 'detail' } : null };
}

export function resourceRoute(reference: ResourceUrl): string {
  return buildRoute(resourceView(reference)) + resourceHash(reference);
}

export function resourceName(target: InspectionTarget): string {
  if (target.kind === 'automation') return target.name;
  if (target.kind === 'delegation') return 'Delegation';
  if (target.kind === 'automation-run') return 'Automation run';
  return target.original;
}
