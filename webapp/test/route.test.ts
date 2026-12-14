import { describe, it, expect } from 'vitest';
import { buildRoute, parseRoute, readInstanceLocation, instanceUrl, ViewState } from '../src/route';

const flow: ViewState = { filter: null, doc: null };

describe('view route round-trip', () => {
  it('round-trips ASCII and non-ASCII ids through the route', () => {
    const ids = [
      '2026-05-08-migration',     // ASCII
      '2026-05-08-项目报告',        // CJK (Han)
      '2026-05-08-회의록',          // Korean (Hangul)
      '2026-05-08-привет',         // Cyrillic
      '2026-05-08-café-résumé',    // accented Latin
      '2026-05-08-สวัสดี',          // Thai (combining marks)
      '2026-05-04T10:00',          // entry id — a timestamp containing a colon
    ];
    for (const id of ids) {
      const state: ViewState = { filter: { type: 'project', id }, doc: null };
      expect(parseRoute(buildRoute(state))).toEqual(state);
    }
  });

  it('round-trips every view-state shape', () => {
    const states: ViewState[] = [
      { filter: null, doc: null },
      { filter: { type: 'project', id: '2026-05-02-migration' }, doc: null },
      { filter: { type: 'action', id: '2026-05-02-deploy-db' }, doc: null },
      { filter: { type: 'entry', id: '2026-05-02T14:30' }, doc: null },
      { filter: { type: 'project', id: '2026-05-02-migration' }, doc: { kind: 'detail' } },
      { filter: { type: 'action', id: '2026-05-02-deploy-db' }, doc: { kind: 'detail' } },
      { filter: null, doc: { kind: 'detail' } }, // the instance detail
      {
        filter: { type: 'project', id: '2026-05-02-migration' },
        doc: { kind: 'asset', path: 'assets/2026-05-02-migration/2026-05-10-schema-review.md' },
      },
      { filter: null, doc: { kind: 'asset', path: 'assets/2026-05-02-migration/2026-05-10-schema-review.md' } },
    ];
    for (const state of states) {
      expect(parseRoute(buildRoute(state))).toEqual(state);
    }
  });

  it('round-trips artifact documents and exact filenames within its instance URL', () => {
    const id = '2026-10-02-设计审查';
    for (const filename of [undefined, 'desktop.png', '100% done #1 (最新).md', 'literal%2F.png', 'trailing.']) {
      for (const filter of [null, { type: 'project' as const, id: '2026-05-02-migration' }, { type: 'action' as const, id: '2026-05-02-deploy-db' }, { type: 'entry' as const, id: '2026-05-02T14:30' }]) {
        const state: ViewState = { filter, doc: { kind: 'artifact', id, ...(filename === undefined ? {} : { filename }) } };
        const route = buildRoute(state);
        const location = readInstanceLocation(instanceUrl('work', route));
        expect(location.instanceId).toBe('work');
        expect(parseRoute(location.route)).toEqual(state);
      }
    }
  });

  it('rejects invalid artifact ids and nested filenames', () => {
    for (const route of [
      'artifact', 'artifact/not-an-id', 'artifact/2026-02-30-report',
      'artifact/2026-10-02-report/', 'artifact/2026-10-02-report/nested/file.md',
      'artifact/2026-10-02-report/nested%2Ffile.md', 'artifact/2026-10-02-report/%2E%2E',
    ]) expect(parseRoute(route)).toEqual(flow);
    expect(() => buildRoute({ filter: null, doc: { kind: 'artifact', id: '2026-10-02-report', filename: '../file' } })).toThrow();
  });

  it('renders the empty state as the empty route', () => {
    expect(buildRoute(flow)).toBe('');
    expect(parseRoute('')).toEqual(flow);
  });

  it('round-trips literal flow search with filters, readers, jumps, and dates', () => {
    const states: ViewState[] = [
      flow,
      { filter: { type: 'project', id: '2026-05-02-migration' }, doc: null },
      { filter: { type: 'action', id: '2026-05-02-deploy-db' }, doc: { kind: 'detail' } },
      { filter: null, doc: { kind: 'artifact', id: '2026-10-02-report', filename: 'questions?.md' } },
      { filter: null, doc: { kind: 'asset', path: 'assets/questions?.md' } },
      { filter: null, doc: null, jump: '2026-05-22T15:30' },
      { filter: null, doc: null, date: { start: '2026-05-22' } },
    ];
    for (const base of states) {
      const state = { ...base, search: 'C++ & café / 项目? #1 = 100%' };
      const route = buildRoute(state);
      expect(route).toContain('?search=');
      expect(parseRoute(route)).toEqual(state);
      const location = readInstanceLocation(instanceUrl('work', route));
      expect(location.instanceId).toBe('work');
      expect(parseRoute(location.route)).toEqual(state);
    }
  });

  it('keeps a single-entry detail independent of flow search', () => {
    const view: ViewState = { filter: { type: 'entry', id: '2026-05-22T15:30' }, doc: null };
    expect(buildRoute({ ...view, search: 'another entry' })).toBe(buildRoute(view));
    expect(parseRoute(`${buildRoute(view)}?search=another+entry`)).toEqual(view);
  });

  it('round-trips managed resource inspection routes', () => {
    const targets = [
      { kind: 'automation', projectId: '2026-10-12-aurora', name: 'Weekly review' },
      { kind: 'delegation', actionId: '2026-10-12-review' },
      { kind: 'occurrence', templateId: '2026-10-12-standup', original: '2026-10-19T09:30:00Z' },
      { kind: 'automation-run', id: '0daffbd9-4298-47ca-abbe-f6edce2883ce' },
    ] as const;
    for (const target of targets) {
      const view = { filter: null, doc: { kind: 'resource', target } } as const;
      expect(parseRoute(buildRoute(view))).toEqual(view);
    }
  });

  it('round-trips an entry source through browsing and document return contexts', () => {
    const source = 'aside:/artifact/2026-10-18-%E5%86%B3%E7%AD%96/queries.json';
    const states: ViewState[] = [
      flow,
      { filter: { type: 'project', id: '2026-05-02-migration' }, doc: null },
      { filter: { type: 'action', id: '2026-05-02-deploy-db' }, doc: { kind: 'detail' } },
      { filter: null, doc: { kind: 'detail' } },
      { filter: null, doc: { kind: 'artifact', id: '2026-10-02-report', filename: 'questions?.md' } },
      { filter: null, doc: { kind: 'asset', path: 'assets/questions?.md' } },
      { filter: null, doc: null, jump: '2026-05-22T15:30' },
      { filter: null, doc: null, date: { start: '2026-05-22' } },
    ];
    for (const base of states) {
      const state = { ...base, source, search: 'launch & review' };
      const route = buildRoute(state);
      expect(parseRoute(route)).toEqual(state);
      expect(new URLSearchParams(route.slice(route.indexOf('?') + 1)).get('source')).toBe(source);
      expect(parseRoute(readInstanceLocation(instanceUrl('work', route)).route)).toEqual(state);
    }
    const entry = { filter: { type: 'entry' as const, id: '2026-05-22T15:30' }, doc: null, source };
    expect(parseRoute(buildRoute({ ...entry, search: 'excluded text' }))).toEqual(entry);
  });

  it('retains unknown valid source identities and canonicalizes their query parameters', () => {
    const source = 'aside:/artifact/2026-10-18-not-installed/arbitrary.json';
    const state = { ...flow, source, search: 'review' };
    expect(parseRoute(`?search=review&source=${encodeURIComponent(source)}&mockSession=preview`)).toEqual(state);
    expect(buildRoute(state)).toBe(`?source=${encodeURIComponent(source)}&search=review`);
    expect(buildRoute({ ...state, source: undefined })).toBe('?search=review');
    expect(buildRoute({ ...state, search: '' })).toBe(`?source=${encodeURIComponent(source)}`);
  });

  it('rejects malformed entry-source identities without losing other valid browsing layers', () => {
    for (const source of ['', 'not-an-artifact', '2026-02-30-invalid', '../2026-10-18-unsafe', 'https://example.com']) {
      expect(parseRoute(`project/aurora?source=${encodeURIComponent(source)}&search=review`)).toEqual({
        filter: { type: 'project', id: 'aurora' }, doc: null, search: 'review',
      });
      expect(() => buildRoute({ ...flow, source })).toThrow();
    }
  });

  it('normalizes outer search whitespace and ignores unrelated query parameters', () => {
    expect(buildRoute({ ...flow, search: '  launch  review  ' })).toBe('?search=launch++review');
    expect(parseRoute('?search=++launch++review++&other=kept-out')).toEqual({ ...flow, search: 'launch  review' });
    expect(parseRoute('project/aurora?search=literal%2Bterm&other=value')).toEqual({ filter: { type: 'project', id: 'aurora' }, doc: null, search: 'literal+term' });
    for (const search of ['', '   ', '\t\n']) expect(buildRoute({ ...flow, search })).toBe('');
    for (const query of ['?search=', '?search=+++', '?other=value']) expect(parseRoute(query)).toEqual(flow);
  });

  it('round-trips the entry jump as a bare entry-id route', () => {
    const id = '2026-05-22T15:30';
    const route = buildRoute({ filter: null, doc: null, jump: id });
    expect(route).toBe(id); // ':' stays raw — the URL shows the id verbatim
    expect(parseRoute(route)).toEqual({ filter: null, doc: null, jump: id });
    // The jump URL is distinct from the entry detail page URL.
    expect(parseRoute(`entry/${id}`)).toEqual({
      filter: { type: 'entry', id },
      doc: null,
    });
  });

  it('round-trips a jump composed with a project/action filter', () => {
    const state = {
      filter: { type: 'project' as const, id: '2026-05-02-migration' },
      doc: null,
      jump: '2026-05-22T15:30',
    };
    const route = buildRoute(state);
    expect(route).toBe(`project/${state.filter.id}/${state.jump}`);
    expect(parseRoute(route)).toEqual(state);
    // Entries have no filtered flow to jump within.
    expect(parseRoute('entry/2026-05-02T14:30/2026-05-22T15:30')).toEqual({ filter: null, doc: null });
  });

  it('encodes ids and asset-path segments, keeping asset slashes real', () => {
    const id = '2026-05-08-项目';
    const route = buildRoute({ filter: { type: 'action', id }, doc: null });
    expect(route).toBe(`action/${encodeURIComponent(id)}`);
    expect(/[^\x00-\x7F]/.test(route)).toBe(false);

    const path = 'assets/2026-05-08-项目/2026-05-10-report.md';
    const assetRoute = buildRoute({ filter: null, doc: { kind: 'asset', path } });
    expect(assetRoute).toBe(`asset/${path.split('/').map(encodeURIComponent).join('/')}`);
    expect(/[^\x00-\x7F]/.test(assetRoute)).toBe(false);
    // Slashes stay real — some servers reject %2F in a request path.
    expect(assetRoute.includes('%2F')).toBe(false);
    expect(assetRoute.split('/').length).toBe(4);
  });

  it('parses a multi-segment asset path as one root-relative path', () => {
    expect(parseRoute('asset/assets/2026-05-02-migration/notes.md')).toEqual({
      filter: null,
      doc: { kind: 'asset', path: 'assets/2026-05-02-migration/notes.md' },
    });
  });

  it('falls back to the raw value for malformed percent-encoding', () => {
    expect(parseRoute('project/%E0%A4')).toEqual({
      filter: { type: 'project', id: '%E0%A4' },
      doc: null,
    });
  });

  it('parses unrecognized or malformed routes as the plain flow', () => {
    expect(parseRoute('bogus/whatever')).toEqual(flow);
    expect(parseRoute('project')).toEqual(flow);
    expect(parseRoute('detail/extra')).toEqual(flow); // the instance detail takes nothing after it
    expect(parseRoute('entry/2026-05-02T14:30/detail')).toEqual(flow); // entries have no detail route
    expect(parseRoute('project/x/detail/extra')).toEqual(flow);
    expect(parseRoute('asset')).toEqual(flow);
    expect(parseRoute('2026-05-22T15:30/extra')).toEqual(flow); // a jump takes nothing after it
    expect(parseRoute('flow')).toEqual(flow); // not a route head — plain-flow fallback
  });
});

describe('instance locations', () => {
  it('keeps chooser and instance timelines distinct', () => {
    expect(readInstanceLocation('/')).toEqual({ instanceId: null, route: '' });
    expect(instanceUrl('work', '')).toBe('/work/');
    expect(readInstanceLocation('/work/')).toEqual({ instanceId: 'work', route: '' });
    expect(readInstanceLocation('/work')).toEqual({ instanceId: 'work', route: '' });
  });

  it('retains a flow query without requiring a trailing instance slash', () => {
    expect(readInstanceLocation('/work?search=hello%2Bworld')).toEqual({ instanceId: 'work', route: '?search=hello%2Bworld' });
    expect(readInstanceLocation('/work/?search=hello%2Bworld')).toEqual({ instanceId: 'work', route: '?search=hello%2Bworld' });
  });

  it('round-trips view state independently for each instance, including system-like IDs', () => {
    for (const id of ['work', 'personal', 'api', 'assets', 'project']) {
      const view: ViewState = { filter: { type: 'action', id: '2026-10-04-项目' }, doc: { kind: 'detail' } };
      const location = readInstanceLocation(instanceUrl(id, buildRoute(view)));
      expect(location.instanceId).toBe(id);
      expect(parseRoute(location.route)).toEqual(view);
    }
  });
});


describe('timeline range and ordering state', () => {
  it('round-trips independent range/order with query, focus and search', () => {
    const view: ViewState = { filter: { type: 'action', id: '2026-10-04-review' }, doc: null,
      source: 'aside:/artifact/2026-10-04-review/arbitrary.json', search: 'calmer',
      range: { start: '2026-10-01', end: '2026-10-30' }, order: 'CREATED_ASC' };
    expect(parseRoute(buildRoute(view))).toEqual(view);
    expect(parseRoute(buildRoute({ ...view, source: undefined }))).toEqual({ ...view, source: undefined });
  });
  it('ignores invalid authored URL ranges/orders and validates generated ranges', () => {
    expect(parseRoute('?range=aside%3A%2Fdate%2F2026-02-30%2F2026-03-01&order=DEADLINE_ASC')).toEqual(flow);
    expect(() => buildRoute({ ...flow, range: { start: '2026-10-30', end: '2026-10-01' } })).toThrow('Invalid date range');
  });
});
