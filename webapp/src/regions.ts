import type { StoreView } from '../../cli/src/core/data-snapshot';
import type { ResourceTarget } from '../../cli/src/core/resource-url';
import { projectionId } from '../../cli/src/core/recurrence';
import { entityFilePath, entryWeek, weekFilePath } from '../lib/types';

export interface RegionSource {
  markdown: string;
  file: string;
}

// Use the same snapshot as the surrounding document. A saved occurrence
// supersedes its projection, whose relative links belong to the template.
export function regionSource(store: StoreView, target: ResourceTarget): RegionSource | undefined {
  switch (target.kind) {
    case 'entry': {
      const markdown = store.getCachedEntryContents().get(target.id);
      if (markdown !== undefined) return { markdown, file: weekFilePath(entryWeek(target.id)) };
      break;
    }
    case 'project':
    case 'action':
    case 'artifact': {
      const record = target.kind === 'project' ? store.getCachedProject(target.id)
        : target.kind === 'action' ? store.getCachedAction(target.id) : store.getCachedArtifact(target.id);
      if (record) return { markdown: record.body, file: entityFilePath(target.kind, target.id) };
      break;
    }
    case 'occurrence': {
      const template = target.templateId;
      const saved = store.getActionIndex().find(({id}) => {
        const occurrence = store.getCachedAction(id)?.frontMatter.occurrence;
        return occurrence?.template === template && occurrence.original === target.original;
      });
      const action = store.getCachedAction(saved?.id ?? projectionId({template, original: target.original}));
      if (action) return { markdown: action.body, file: entityFilePath('action', saved?.id ?? template) };
    }
  }
}

// Track unavailable targets too, so an edit can repair an open page.
const sources = new WeakMap<HTMLElement, ResourceTarget>();
export function registerRegionEmbed(element: HTMLElement, target: ResourceTarget): void {
  element.dataset.regionEmbed = '';
  sources.set(element, target);
}

export function regionTargets(root: ParentNode | null): ResourceTarget[] {
  return Array.from(root?.querySelectorAll<HTMLElement>('[data-region-embed]') ?? [])
    .flatMap(element => sources.get(element) ?? []);
}
