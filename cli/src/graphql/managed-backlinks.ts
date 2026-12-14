import type { ContentReference } from '../core/content-reference.js';
import type { SourceRecordKind } from '../source/source-health.js';

export type BacklinkTarget = Pick<ContentReference, 'kind' | 'id' | 'filename'>;

export interface ManagedBacklink {
  sourceKind: SourceRecordKind | 'instance';
  handle: string;
  filePath: string;
  field: string;
  targetHandle: string;
}

export interface ManagedBacklinkObservation {
  handle: string;
  found: boolean;
  backlinks: readonly ManagedBacklink[];
  issue?: string;
}

export interface BacklinkRequestOptions {
  signal: AbortSignal;
  check: () => void;
  /** Durable authority proven to resolve to the selected exact checkout. */
  localAuthority?: string | null;
}

export interface BacklinkPagination {
  offset?: number | null;
  limit?: number | null;
}

export function managedBacklinkPage({handle, backlinks, issue}: Omit<ManagedBacklinkObservation, 'found'>,
  {offset: requestedOffset, limit: requestedLimit}: BacklinkPagination = {},
) {
  const offset = requestedOffset ?? 0;
  const limit = requestedLimit ?? 20;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Backlink offset must be a nonnegative integer.');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Backlink limit must be between 1 and 100.');
  const nodes = backlinks.slice(offset, offset + limit);
  return {handle, complete: issue === undefined, issue: issue ?? null, nodes, offset, count: nodes.length, totalCount: backlinks.length};
}
