import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BulkMarkdownEdits} from '../src/daemon/bulk-markdown.js';
import {BULK_MARKDOWN_RECEIPT_BYTES_LIMIT} from '../src/graphql/bulk-markdown.js';
import {executeGraphQL} from '../src/graphql/schema.js';
import {RegexWorkerPool} from '../src/mcp/search.js';
import {handleCapture} from '../src/mcp/tools/capture.js';
import {init} from '../src/source/bootstrap.js';
import type {MutationChange} from '../src/source/mutation-result.js';
import {Store} from '../src/source/store.js';

describe('bulk Markdown selection and apply guards', () => {
  let root: string, store: Store, matcher: RegexWorkerPool;

  beforeEach(() => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date('2026-10-10T12:00:00Z'));
    root = mkdtempSync(join(tmpdir(), 'aside-bulk-markdown-selection-'));
    init(root, {name: 'Bulk selection', description: 'Recurrence fixture'});
    store = new Store(root);
    matcher = new RegexWorkerPool();
    handleCapture(store, {
      content: 'Review context',
      description: 'Review context',
      projects: [{name: 'Team', description: 'Team', body: 'old'}],
      actions: [{name: 'Annual review', description: 'Annual',
        recurrence: [{dtstart: '2020-01-01', rrule: 'FREQ=YEARLY'}]}],
    });
  });

  afterEach(async () => {
    await matcher.close();
    store.close();
    rmSync(root, {recursive: true, force: true});
    vi.useRealTimers();
  });

  it('requires an explicit date range when a nested absence filter omits eligible occurrences', async () => {
    const edits = new BulkMarkdownEdits();
    const options = {signal: new AbortController().signal, check: () => {}};
    const input = {
      instancePath: root,
      find: {literal: 'old'},
      replacement: 'new',
    };
    const occurrence = {projected: true};
    const implicit = await edits.prepare(store, {...input,
      select: {projects: {actions: {none: {occurrence, not: {scheduledTo: '2030-12-31'}}}}},
    }, matcher, options);
    expect(implicit.planId).toBeNull();
    expect(implicit.blockers).toEqual([expect.stringContaining('explicit scheduledFrom and scheduledTo')]);

    const explicit = await edits.prepare(store, {...input,
      select: {projects: {actions: {none: {occurrence, scheduledFrom: '2031-01-01', scheduledTo: '2031-01-01'}}}},
    }, matcher, options);
    expect(explicit).toMatchObject({planId: null, blockers: [], affectedRecords: 0});
  });

  it('blocks an oversized selector even when it would only change one record', async () => {
    const edits = new BulkMarkdownEdits();
    const [project] = store.getProjects().keys();
    const preview = await edits.prepare(store, {
      instancePath: root,
      select: {projects: {ids: [project, 'x'.repeat(2 * 1024 * 1024)]}},
      find: {literal: 'old'},
      replacement: 'new',
    }, matcher, {signal: new AbortController().signal, check: () => {}});
    expect(preview).toMatchObject({planId: null, blockers: [expect.stringContaining('filters are too large')]});
  });

  it('allows the same plan to be applied separately after a receipt budget rejection', async () => {
    const edits = new BulkMarkdownEdits();
    const preview = await edits.prepare(store, {
      instancePath: root, select: {projects: {}}, find: {literal: 'old'}, replacement: 'new',
    }, matcher, {signal: new AbortController().signal, check: () => {}});
    expect(preview.planId).toEqual(expect.any(String));
    expect(() => edits.take(preview.planId!, () => {throw new Error('too large');})).toThrow('too large');
    expect(edits.take(preview.planId!, () => {}).changes).toHaveLength(1);
  });

  it('reserves space for an alias before starting even the first bulk apply', async () => {
    const applied: string[] = [];
    const result = await executeGraphQL(store, 'mutation', {document: `mutation {
      aliased: applyBulkMarkdownEdit(planId: "large") { changedRecords }
      applyBulkMarkdownEdit(planId: "same-size") { changedRecords }
    }`}, {
      applyBulkMarkdownEdit: async (planId, {checkReceiptBudget}) => {
        checkReceiptBudget(BULK_MARKDOWN_RECEIPT_BYTES_LIMIT);
        applied.push(planId);
        return {root, instanceId: store.getManifest().id, result: {status: 'SUCCEEDED', changes: [], failures: []}};
      },
    });
    expect(applied).toEqual(['same-size']);
    expect(result.errors?.[0]).toMatchObject({path: ['aliased']});
    expect(result.extensions).toMatchObject({complete: false, mutations: [{operation: 'applyBulkMarkdownEdit', error: null}]});
  });

  it('checks the cumulative cost of earlier receipts before starting each bulk apply', async () => {
    const changes: MutationChange[] = Array.from({length: 10_000}, (_, index) => ({
      kind: 'project', id: String(index), path: join(root, 'projects', 'x'.repeat(200), `${index}.md`),
      effect: 'UPDATED', fields: ['body'],
    }));
    const applied: string[] = [];
    const result = await executeGraphQL(store, 'mutation', {document: `mutation {
      first: applyBulkMarkdownEdit(planId: "first") {changedRecords}
      overflow: applyBulkMarkdownEdit(planId: "overflow") {changedRecords}
      small: applyBulkMarkdownEdit(planId: "small") {changedRecords}
    }`}, {
      applyBulkMarkdownEdit: async (planId, {checkReceiptBudget}) => {
        const saved = planId === 'small' ? changes.slice(0, 1) : changes;
        checkReceiptBudget(Buffer.byteLength(JSON.stringify(saved)) + 256);
        applied.push(planId);
        return {root, instanceId: store.getManifest().id, result: {status: 'SUCCEEDED', changes: saved, failures: []}};
      },
    });
    expect(applied).toEqual(['first', 'small']);
    expect(result.data).toEqual({first: {changedRecords: 10_000}, overflow: null, small: {changedRecords: 1}});
    expect(result.errors?.[0]).toMatchObject({path: ['overflow'], message: expect.stringContaining('separate request')});
    expect(result.extensions.mutations.map(receipt => receipt.changes.length)).toEqual([10_000, 1]);
    expect(result.extensions.mutations.map(receipt => receipt.responseKey)).toEqual(['first', 'small']);
  });
});
