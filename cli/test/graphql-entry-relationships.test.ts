import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {mkdtempSync, rmSync} from 'node:fs';
import {executeGraphQL} from '../src/graphql/schema.js';
import {handleCapture} from '../src/mcp/tools/capture.js';
import {handleUpdateEntry} from '../src/mcp/tools/update.js';
import {init} from '../src/source/bootstrap.js';
import {Store} from '../src/source/store.js';

describe.each(['project', 'action'] as const)('entry and %s relationships', kind => {
  const field = `${kind}s`;
  let dir: string, store: Store, target: string, tagged: string, mentioned: string, both: string, unrelated: string;
  const query = async (document: string, variables?: Record<string, unknown>) => {
    const result = await executeGraphQL(store, 'query', {document, variables});
    expect(result.errors).toBeUndefined();
    expect(result.extensions!.diagnostics).toEqual([]);
    return result.data!;
  };
  beforeEach(() => {
    vi.spyOn(Store.prototype, 'watch').mockImplementation(() => {});
    dir = mkdtempSync('/tmp/aside-entry-relationships-');
    init(dir, {name: 'Relationships', description: 'Relationships'});
    store = new Store(dir);
    const created = handleCapture(store, {content: 'Tag', description: 'Tag',
      [field]: [{name: 'Target', description: 'Target'}]}, new Date(2026, 9, 1, 10));
    target = (kind === 'project' ? created.createdProjectIds : created.createdActionIds)[0];
    tagged = created.entryId;
    const url = `aside:/${kind}/${target}`;
    const capture = (day: number, content: string, tag = false) => handleCapture(store,
      {content, description: 'Context', ...tag ? {[field]: [target]} : {}}, new Date(2026, 9, day, 10)).entryId;
    mentioned = capture(2, `[Target](${url}) and again ${url}`);
    both = capture(3, `Both ${url}`, true);
    unrelated = capture(4, `Literal \`${url}\` and foreign aside://other/${kind}/${target}`);
  });
  afterEach(() => { store.close(); vi.restoreAllMocks(); rmSync(dir, {recursive: true, force: true}); });

  it('returns the same complete set of reasons from either endpoint, once per pair', async () => {
    const data = await query(`{
      entries(orderBy: CREATED_ASC) { nodes { id ${field} { nodes { ${kind} { id } relationships } } } }
      ${kind}(id: "${target}") { entries(orderBy: CREATED_ASC) { nodes { entry { id } relationships } } }
    }`);
    const rows = [[tagged, ['TAGGED']], [mentioned, ['MENTIONED']], [both, ['TAGGED', 'MENTIONED']]] as const;
    expect(data.entries).toEqual({nodes: [
      ...rows.map(([id, relationships]) => ({id, [field]: {nodes: [{[kind]: {id: target}, relationships}]}})),
      {id: unrelated, [field]: {nodes: []}},
    ]});
    expect(data[kind]).toEqual({entries: {nodes: rows.map(([id, relationships]) => ({entry: {id}, relationships}))}});
  });

  it.each(['TAGGED', 'MENTIONED'])('filters %s before ordering, counts and pagination in both directions', async relationship => {
    const single = relationship === 'TAGGED' ? tagged : mentioned;
    const data = await query(`query($reason: EntryRelationshipKind!) {
      ${kind}(id: "${target}") {
        first: entries(relationship: $reason, limit: 1) { totalCount nodes { entry { id } relationships } }
        second: entries(relationship: $reason, offset: 1, limit: 1) { count totalCount offset nodes { entry { id } } }
        countOnly: entries(relationship: $reason, where: {ids: ["${single}"]}) { totalCount }
      }
      dual: entry(id: "${both}") { ${field}(relationship: $reason) { nodes { relationships } } }
      other: entry(id: "${single === tagged ? mentioned : tagged}") { ${field}(relationship: $reason) { totalCount } }
    }`, {reason: relationship});
    expect(data[kind]).toEqual({
      first: {totalCount: 2, nodes: [{entry: {id: both}, relationships: ['TAGGED', 'MENTIONED']}]},
      second: {count: 1, totalCount: 2, offset: 1, nodes: [{entry: {id: single}}]}, countOnly: {totalCount: 1},
    });
    expect(data.dual).toEqual({[field]: {nodes: [{relationships: ['TAGGED', 'MENTIONED']}]}});
    expect(data.other).toEqual({[field]: {totalCount: 0}});
  });

  it('applies some, none and relationship-only filters to the same pairs and keeps ID shortcuts tag-only', async () => {
    const data = await query(`{
      any: entries(where: {${field}: {some: {ids: ["${target}"]}}}) { totalCount }
      tags: entries(where: {${kind}Ids: ["${target}"]}) { nodes { id } }
      only: entries(where: {and: [
        {${field}: {relationship: MENTIONED, some: {regex: "Target"}}},
        {${field}: {relationship: TAGGED, none: {ids: ["${target}"]}}}
      ]}) { nodes { id } }
      either: entries(where: {${field}: {relationship: MENTIONED}}) { nodes { id } }
      found: ${field}(where: {entries: {relationship: MENTIONED, some: {ids: ["${both}"]}, none: {ids: ["${tagged}"]}}}) { nodes { id } }
      excluded: ${field}(where: {entries: {relationship: TAGGED, some: {ids: ["${mentioned}"]}}}) { totalCount }
    }`);
    expect(data).toEqual({any: {totalCount: 3}, tags: {nodes: [{id: both}, {id: tagged}]},
      only: {nodes: [{id: mentioned}]}, either: {nodes: [{id: both}, {id: mentioned}]},
      found: {nodes: [{id: target}]}, excluded: {totalCount: 0}});
  });

  it('includes mention-only entries when filtering for no tags', async () => {
    const data = await query(`{
      untagged: entries(where: {${kind}Ids: []}) { nodes { id } }
      unrelated: entries(where: {${field}: {none: {}}}) { nodes { id } }
      empty: entries(where: {ids: []}) { totalCount }
    }`);
    expect(data).toEqual({
      untagged: {nodes: [{id: unrelated}, {id: mentioned}]},
      unrelated: {nodes: [{id: unrelated}]},
      empty: {totalCount: 0},
    });
  });

  it('updates both directions when a tag or mention is removed independently', async () => {
    const read = () => query(`{
      entry(id: "${both}") { ${field} { nodes { relationships } } }
      ${kind}(id: "${target}") { entries(where: {ids: ["${both}"]}) { nodes { relationships } } }
    }`);
    const expected = (...relationships: string[]) => {
      const nodes = relationships.length ? [{relationships}] : [];
      return {entry: {[field]: {nodes}}, [kind]: {entries: {nodes}}};
    };
    expect(await read()).toEqual(expected('TAGGED', 'MENTIONED'));
    handleUpdateEntry(store, {id: both, [field]: []});
    expect(await read()).toEqual(expected('MENTIONED'));
    handleUpdateEntry(store, {id: both, [field]: [target], content: 'Tag only'});
    expect(await read()).toEqual(expected('TAGGED'));
    handleUpdateEntry(store, {id: both, [field]: []});
    expect(await read()).toEqual(expected());
  });
});
