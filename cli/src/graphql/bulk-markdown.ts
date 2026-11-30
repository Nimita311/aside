import type { SearchMatcher } from '../mcp/search.js';
import type { MutationResult } from '../source/mutation-result.js';
import type { Store } from '../source/store.js';
import { QueryView, type RecordNode, type Where } from './query.js';

export const BULK_MARKDOWN_RECEIPT_BYTES_LIMIT = 4 * 1024 * 1024;

export interface BulkMarkdownSelection {
  entries?: Where | null;
  projects?: Where | null;
  actions?: Where | null;
  artifacts?: Where | null;
}

export interface BulkMarkdownEditInput {
  instancePath: string;
  select: BulkMarkdownSelection;
  find: {literal: string} | {regex: string};
  replacement: string;
}

export interface BulkMarkdownEditChange {
  handle: string;
  filePath: string;
  before(args: {offset?: number | null}): string;
  after(args: {offset?: number | null}): string;
  textOffset: number;
  beforeLength: number;
  afterLength: number;
  textTruncated: boolean;
}

export interface BulkMarkdownEditPreview {
  planId: string | null;
  affectedRecords: number;
  affectedFiles: number;
  blockers: readonly string[];
  changes(args: {offset?: number | null; limit?: number | null}): {
    nodes: readonly BulkMarkdownEditChange[];
    count: number;
    totalCount: number;
    offset: number;
  };
}

export interface BulkMarkdownEditResult {
  root: string;
  instanceId: string;
  result: MutationResult;
  readbackError?: string;
}

export interface BulkMarkdownRequestOptions {
  signal: AbortSignal;
  check: () => void;
}

export interface BulkMarkdownApplyOptions extends BulkMarkdownRequestOptions {
  checkReceiptBudget: (bytes: number) => void;
}

const selectors = [['entries', 'entry'], ['projects', 'project'], ['actions', 'action'], ['artifacts', 'artifact']] as const;

export async function selectBulkMarkdownRecords(store: Store, select: BulkMarkdownSelection,
  options: {matcher?: SearchMatcher; signal?: AbortSignal; check?: () => void} = {},
): Promise<{records: RecordNode[]; blocker?: string}> {
  const groups = selectors.filter(([group]) => select[group] != null);
  if (!groups.length) throw new Error('Select at least one kind of saved record for a bulk Markdown edit. Use {} to select every saved record of that kind.');
  options.check?.();
  const view = new QueryView(store, options.matcher, options.signal);
  const records: RecordNode[] = [];
  for (const [group, kind] of groups) {
    for (const record of await view.selectSaved(kind, select[group] ?? {})) records.push(record);
    options.check?.();
  }
  const issue = view.issues.find(issue => issue.code === 'graphql_recurrence_projection');
  const range = view.defaultProjectionRanges[0];
  return {records, blocker: issue?.message ?? (range && `${range.path}: ${range.message}`)};
}
