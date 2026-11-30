import type { WebappConfig, WebappSidebarItem, WebappSidebarSection } from './types.js';

export class SidebarConflictError extends Error {
  constructor(message = 'Pinned content changed elsewhere. Refresh and try again.') {
    super(message); this.name = 'SidebarConflictError';
  }
}

// Browser pinning changes one intention against an observed declaration. Agent
// replacements use their existing API and intentionally do not use this guard.
export function assertSidebarUnchanged(current: unknown, expected: unknown): void {
  const prior = assertWebappSidebar(expected);
  let actual: WebappSidebarSection[];
  try { actual = assertWebappSidebar(current); }
  catch { throw new SidebarConflictError('The current sidebar declaration is invalid. Ask the agent to repair it before pinning content.'); }
  if (JSON.stringify(actual) !== JSON.stringify(prior)) throw new SidebarConflictError();
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function object(value: unknown, path: string, fields: readonly string[]): Record<string, unknown> {
  if (!record(value)) throw new Error(`${path} must be an object.`);
  for (const key of Object.keys(value)) if (!fields.includes(key)) throw new Error(`${path}.${key} is not a supported field.`);
  return value;
}
function text(value: unknown, path: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${path} must be nonblank text.`);
  return value;
}

// Targets are authored smart elements or canonical Aside URLs. This boundary
// validates the declaration's shape without restricting future target syntax.
export function assertWebappSidebar(value: unknown): WebappSidebarSection[] {
  if (!Array.isArray(value)) throw new Error('webapp.sidebar must be an ordered array of sections.');
  return value.map((rawSection, sectionIndex) => {
    const path = `webapp.sidebar[${sectionIndex}]`;
    const section = object(rawSection, path, ['title', 'items']);
    if (!Array.isArray(section.items)) throw new Error(`${path}.items must be an ordered array.`);
    const items = section.items.map((rawItem, itemIndex): WebappSidebarItem => {
      const itemPath = `${path}.items[${itemIndex}]`;
      const item = object(rawItem, itemPath, ['label', 'timeline', 'entity']);
      const timeline = Object.hasOwn(item, 'timeline'), entity = Object.hasOwn(item, 'entity');
      if (timeline === entity) throw new Error(`${itemPath} must contain exactly one of timeline or entity.`);
      const label = item.label === undefined ? {} : { label: text(item.label, `${itemPath}.label`) };
      return timeline ? { ...label, timeline: text(item.timeline, `${itemPath}.timeline`) }
        : { ...label, entity: text(item.entity, `${itemPath}.entity`) };
    });
    return { ...(section.title === undefined ? {} : { title: text(section.title, `${path}.title`) }), items };
  });
}

export function assertWebappAllowedLinkSchemes(value: unknown): string[] {
  const path = 'webapp.allowedLinkSchemes';
  if (!Array.isArray(value)) throw new Error(`${path} must be a list of URI scheme names.`);
  return value.map((scheme, index) => {
    if (typeof scheme !== 'string' || !/^[a-z][a-z0-9+.-]*$/i.test(scheme)) {
      throw new Error(`${path}[${index}] must be a URI scheme name without a colon.`);
    }
    const normalized = scheme.toLowerCase();
    if (normalized === 'javascript' || normalized === 'data') {
      throw new Error(`${path}[${index}] cannot be javascript or data.`);
    }
    return normalized;
  });
}

export function assertWebappSettings(value: unknown): WebappConfig {
  const settings = object(value, 'webapp', ['sidebar', 'allowedLinkSchemes']);
  const parsed: WebappConfig = {};
  if (settings.sidebar !== undefined) parsed.sidebar = assertWebappSidebar(settings.sidebar);
  if (settings.allowedLinkSchemes !== undefined) parsed.allowedLinkSchemes = assertWebappAllowedLinkSchemes(settings.allowedLinkSchemes);
  return parsed;
}
