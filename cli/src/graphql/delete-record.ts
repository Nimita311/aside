import type { MutationResult } from '../source/mutation-result.js';
import { managedBacklinkPage, type BacklinkPagination, type ManagedBacklink } from './managed-backlinks.js';

export interface DeletionCheck {
  id: string;
  handle: string;
  backlinks: readonly ManagedBacklink[];
  /** An incomplete scan blocks deletion, but other blockers can follow a complete scan. */
  issue?: string;
  blocker?: string;
}

export interface DeleteRecordResult extends DeletionCheck {
  root: string;
  instanceId: string;
  result: MutationResult;
  readbackError?: string;
}

export function deletionCheckPayload(check: DeletionCheck) {
  const {id, handle, backlinks} = check;
  const count = backlinks.length;
  const backlinkBlocker = count ? `Deletion is blocked by ${count} incoming ${count === 1 ? 'reference' : 'references'}.` : null;
  const recovery = count
    ? 'For saved record Markdown, use Query.previewBulkMarkdownEdit and Mutation.applyBulkMarkdownEdit. Use typed updates for metadata and Mutation.updateInstance for instance instructions. Inspect Query.recordDeletionCheck before retrying deletion.'
    : null;
  return {
    id, handle, recovery,
    blocker: [check.blocker, backlinkBlocker].filter(Boolean).join(' ') || null,
    backlinks: (args: BacklinkPagination) => managedBacklinkPage(check, args),
  };
}
