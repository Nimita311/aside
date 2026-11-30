import { createHash, randomUUID } from 'node:crypto';
import { isInstanceId } from '../core/identity.js';
import { BULK_MARKDOWN_RECEIPT_BYTES_LIMIT, selectBulkMarkdownRecords, type BulkMarkdownEditInput, type BulkMarkdownEditPreview, type BulkMarkdownRequestOptions } from '../graphql/bulk-markdown.js';
import type { RecordNode } from '../graphql/query.js';
import type { RegexWorkerPool } from '../mcp/search.js';
import type { MarkdownBodyEdit, MarkdownBodyPatch } from '../source/bulk-markdown.js';
import type { Store } from '../source/store.js';

const PLAN_LIFETIME_MS = 10 * 60_000;
const PLAN_COUNT_LIMIT = 16;
const PLAN_BYTES_LIMIT = 64 * 1024 * 1024;
const PLAN_SELECTOR_BYTES_LIMIT = 4 * 1024 * 1024;
const PREVIEW_TEXT_LIMIT = 2048;

interface BodyChange extends MarkdownBodyPatch {
  handle: string;
}

interface Plan {
  root: string;
  instanceId: string;
  version: string;
  selector: string;
  selected: string;
  changes: (BodyChange & MarkdownBodyEdit)[];
  expiresAt: number;
  bytes: number;
  receiptBytes: number;
}

export function bulkMarkdownBlocker(store: Store): string | undefined {
  const health = store.getSourceHealth();
  if (!health.complete) {
    const issue = health.issue!;
    return `Instance source is incomplete${issue.file ? ` (${issue.file})` : ''}. ${issue.message}`;
  }
  if (!isInstanceId(store.getManifest().id)) return 'Bulk edits require a valid instance ID in aside.md.';
}

function previewChange({handle, path: filePath, text: before, replacement: after}: BodyChange) {
  const textTruncated = Math.max(before.length, after.length) > PREVIEW_TEXT_LIMIT;
  let textOffset = 0;
  if (textTruncated) {
    while (textOffset < before.length && textOffset < after.length && before[textOffset] === after[textOffset]) textOffset++;
    textOffset = Math.max(0, textOffset - Math.floor(PREVIEW_TEXT_LIMIT / 4));
  }
  const page = (text: string, offset: number) => {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Bulk edit text offset must be a nonnegative integer.');
    return text.slice(offset, offset + PREVIEW_TEXT_LIMIT);
  };
  return {handle, filePath, textOffset, textTruncated, beforeLength: before.length, afterLength: after.length,
    before: ({offset}: {offset?: number | null}) => page(before, offset ?? textOffset),
    after: ({offset}: {offset?: number | null}) => page(after, offset ?? textOffset)};
}

function preview(planId: string | null, changes: readonly BodyChange[], blockers: readonly string[] = []): BulkMarkdownEditPreview {
  return {
    planId, affectedRecords: changes.length, affectedFiles: new Set(changes.map(change => change.path)).size, blockers,
    changes({offset: requestedOffset, limit: requestedLimit}) {
      const offset = requestedOffset ?? 0;
      const limit = requestedLimit ?? 20;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Bulk edit preview offset must be a nonnegative integer.');
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Bulk edit preview limit must be between 1 and 100.');
      const nodes = changes.slice(offset, offset + limit).map(previewChange);
      return {nodes, offset, count: nodes.length, totalCount: changes.length};
    },
  };
}

function selectionVersion(records: readonly RecordNode[]): string {
  const hash = createHash('sha256');
  for (const node of records) hash.update(JSON.stringify([node.handle, node.filePath]));
  return hash.digest('hex');
}

export class BulkMarkdownEdits {
  private readonly plans = new Map<string, Plan>();
  private bytes = 0;

  async prepare(store: Store, input: BulkMarkdownEditInput, matcher: RegexWorkerPool, options: BulkMarkdownRequestOptions): Promise<BulkMarkdownEditPreview> {
    const blocker = bulkMarkdownBlocker(store);
    if (blocker) return preview(null, [], [blocker]);
    // Store the selector as one bounded string. An ID filter can be large even
    // when virtually none of its IDs match records in the instance.
    const selector = JSON.stringify(input.select);
    const selectorBytes = 2 * selector.length;
    if (selectorBytes > PLAN_SELECTOR_BYTES_LIMIT) return preview(null, [], ['The bulk edit record filters are too large. Narrow the filters and preview again.']);
    const version = store.getSourceVersion();
    const {records, blocker: selectionBlocker} = await selectBulkMarkdownRecords(store, input.select, {matcher, ...options});
    options.check();
    if (store.getSourceVersion() !== version) throw new Error('Instance changed during the bulk edit preview. Preview the edit again.');
    if (selectionBlocker) return preview(null, [], [selectionBlocker]);
    if (records.some(record => record.filePath === null)) return preview(null, [], ['A selected record has no published source file.']);
    const bodies: string[] = records.map(node => node.kind === 'entry' ? node.record.content : node.record.body);
    const replacements = await matcher.replace(input.find, input.replacement, bodies, {signal: options.signal});
    options.check();
    if (store.getSourceVersion() !== version) throw new Error('Instance changed during the bulk edit preview. Preview the edit again.');
    const changes: BodyChange[] = [];
    let bytes = selectorBytes, receiptBytes = 256;
    for (const [index, node] of records.entries()) {
      const before = bodies[index], after = replacements[index];
      if (before === after) continue;
      changes.push({kind: node.kind, id: node.id, handle: node.handle, path: node.filePath!, text: before, replacement: after});
      bytes += Buffer.byteLength(before) + Buffer.byteLength(after) + Buffer.byteLength(node.handle) + Buffer.byteLength(node.filePath!) + 256;
      // Confirmed changes are always returned, even when the payload omits them.
      receiptBytes += 1 + Buffer.byteLength(JSON.stringify({kind: node.kind, id: node.id, effect: 'UPDATED', path: node.filePath,
        fields: [node.kind === 'entry' ? 'content' : 'body']}));
    }
    if (!changes.length) return preview(null, changes);
    if (bytes > PLAN_BYTES_LIMIT || receiptBytes > BULK_MARKDOWN_RECEIPT_BYTES_LIMIT) {
      return preview(null, changes, ['This bulk edit is too large. Narrow the record filters and preview again.']);
    }
    const {versions, blockers} = store.previewMarkdownBodyEdits(changes);
    options.check();
    if (blockers.length) return preview(null, changes, blockers);

    this.prune();
    while (this.plans.size >= PLAN_COUNT_LIMIT || this.bytes + bytes > PLAN_BYTES_LIMIT) {
      this.remove(this.plans.keys().next().value!);
    }
    const planId = randomUUID();
    this.plans.set(planId, {root: store.getDataDir(), instanceId: store.getManifest().id, version, selector, selected: selectionVersion(records),
      changes: changes.map(change => ({...change, version: versions.get(change.path)!})),
      expiresAt: Date.now() + PLAN_LIFETIME_MS, bytes, receiptBytes});
    this.bytes += bytes;
    return preview(planId, changes);
  }

  async assertSelectionCurrent(store: Store, plan: Plan, matcher: RegexWorkerPool, options: BulkMarkdownRequestOptions): Promise<void> {
    const selector: BulkMarkdownEditInput['select'] = JSON.parse(plan.selector);
    const {records, blocker} = await selectBulkMarkdownRecords(store, selector, {matcher, ...options});
    options.check();
    if (blocker || selectionVersion(records) !== plan.selected) {
      throw new Error('The selected records changed since the bulk edit preview. Preview the edit again.');
    }
  }

  inspect(planId: string): BulkMarkdownEditPreview {
    return preview(planId, this.get(planId).changes);
  }

  take(planId: string, checkReceiptBudget: (bytes: number) => void): Plan {
    const plan = this.get(planId);
    checkReceiptBudget(plan.receiptBytes);
    this.remove(planId);
    return plan;
  }

  private get(planId: string): Plan {
    this.prune();
    const plan = this.plans.get(planId);
    if (!plan) throw new Error('Bulk edit preview is unavailable or expired. Preview the edit again.');
    return plan;
  }

  private prune(): void {
    for (const [id, plan] of this.plans) if (plan.expiresAt <= Date.now()) this.remove(id);
  }

  private remove(id: string): void {
    this.bytes -= this.plans.get(id)!.bytes;
    this.plans.delete(id);
  }
}
