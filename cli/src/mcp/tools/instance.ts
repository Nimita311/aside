import { isMap, isScalar, parseDocument } from 'yaml';
import { stringifyYaml } from '../../core/yaml.js';
import { Store } from '../../source/store.js';
import { assertAutomationDeclarations } from '../../automation/declaration.js';
import type { AutomationDeclarations } from '../../core/automation.js';
import {assertWebappSettings} from '../../core/webapp-config.js';
import type {WebappConfig} from '../../core/types.js';
import { mergeMetadata, metadataValue, RECORD_FRONT_MATTER, type MetadataField } from '../../core/metadata.js';
import { applyAutomationEditsToMetadata, assertAutomationEdits, type AutomationEdits } from '../../core/automation-edits.js';
import { trackMutation } from '../../source/mutation-result.js';
import { readMarkdownSource } from './content-source.js';

export interface UpdateInstanceArgs {
  name?: string;
  description?: string;
  webapp?: WebappConfig;
  automations?: AutomationDeclarations | null;
  automationEdits?: AutomationEdits | null;
  body?: string;
  body_file?: string;
  scheduledEventTitlePrefix?: string | null;
  doneEventTitlePrefix?: string | null;
}

const CONFIG_KEYS = ['scheduledEventTitlePrefix', 'doneEventTitlePrefix'] as const;

export function handleUpdateInstance(store: Store, args: UpdateInstanceArgs): void {
  trackMutation(store, () => updateInstance(store, args));
}
function updateInstance(store: Store, args: UpdateInstanceArgs): void {
  if (Object.values(args).some(value => value !== undefined)) {
    if (args.automations !== undefined && args.automationEdits != null) throw new Error('Use either automations or automationEdits, not both.');
    const projectExists = (id: string) => !!store.getProject(id);
    const automations = args.automations == null ? undefined : assertAutomationDeclarations(args.automations, projectExists);
    const edits = args.automationEdits == null ? undefined : assertAutomationEdits(args.automationEdits, projectExists);
    const webappEdits = Object.entries(args.webapp === undefined ? {} : assertWebappSettings(args.webapp));
    if (args.body !== undefined && typeof args.body !== 'string') throw new Error('body must be text; omit to preserve instructions or use an empty string to clear them.');
    const body = readMarkdownSource(args.body, args.body_file, 'body')?.trim();
    for (const key of CONFIG_KEYS) {
      if (args[key] !== undefined && args[key] !== null && typeof args[key] !== 'string') throw new Error(`${key} must be text or null.`);
    }
    const edited = Object.entries(args).filter(([, value]) => value !== undefined).map(([key]) => key === 'body_file' ? 'body' : key);
    store.editInstance(edited, original => {
      const match = original.match(RECORD_FRONT_MATTER);
      if (!match) throw new Error('Cannot update instance: aside.md must have YAML front matter.');
      const source = (match[2] ?? '').replace(/\r(?=\n|$)/g, '');
      const document = parseDocument(source, { intAsBigInt: true });
      if (document.errors.length || !isMap(document.contents)) throw new Error('Cannot update instance: invalid manifest YAML.');
      try { document.toJS({ mapAsMap: true }); }
      catch { throw new Error('Cannot update instance: existing YAML aliases cannot be resolved. Repair them before retrying.'); }
      const desired = parseDocument('{}');
      const fields: MetadataField[] = [];
      for (const key of ['name', 'description'] as const) {
        const value = args[key];
        if (value === undefined) continue;
        if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} must be nonblank text.`);
        desired.set(key, value.trim());
        fields.push(key);
      }
      if (args.automations !== undefined) {
        if (automations && Object.keys(automations).length) desired.set('automations', automations);
        fields.push('automations');
      }
      if (CONFIG_KEYS.some(key => args[key] !== undefined) || webappEdits.length) {
        const configPairs = document.contents.items.filter(pair => metadataValue(pair.key, document) === 'config');
        if (configPairs.length > 1) throw new Error('Cannot update instance: existing metadata repeats config after resolving YAML aliases. Repair the duplicate field before retrying.');
        const currentConfig = configPairs[0]?.value;
        const replaceConfig = isScalar(currentConfig) && currentConfig.value === null;
        if (currentConfig != null && !replaceConfig && !isMap(currentConfig)) throw new Error('Cannot update instance: config must be a YAML mapping. Resolve aliased or malformed config before retrying.');
        for (const key of CONFIG_KEYS) {
          if (args[key] === undefined) continue;
          if (args[key] !== null) desired.setIn(['config', key], args[key]);
          if (!replaceConfig) fields.push(['config', key]);
        }
        if (webappEdits.length) {
          const currentWebapp = isMap(currentConfig) ? currentConfig.get('webapp', true) : undefined;
          const replaceWebapp = isScalar(currentWebapp) && currentWebapp.value === null;
          if (currentWebapp != null && !replaceWebapp && !isMap(currentWebapp)) throw new Error('Cannot update instance: config.webapp must be a YAML mapping. Resolve aliased or malformed settings before retrying.');
          for (const [key, value] of webappEdits) {
            desired.setIn(['config', 'webapp', key], value);
            if (!replaceConfig && !replaceWebapp) fields.push(['config', 'webapp', key]);
          }
          if (!replaceConfig && replaceWebapp) fields.push(['config', 'webapp']);
        }
        if (replaceConfig) fields.push('config');
      }
      const newline = match[1].endsWith('\r\n') ? '\r\n' : '\n';
      // Merge each owned field through the original YAML so aliases elsewhere
      // retain their prior values, rather than inheriting edits to shared anchors.
      let yaml = fields.length ? mergeMetadata(source, stringifyYaml(desired.toJS()), fields, 'instance', true) : source;
      if (edits) yaml = applyAutomationEditsToMetadata(yaml, edits, 'instance');
      // A body-only edit keeps the original metadata bytes, including its fence
      // separator. YAML edits preserve significant trailing block-scalar space.
      const metadata = fields.length || edits ? `${yaml.replace(/\n/g, newline)}${newline}` : match[2] === undefined ? '' : `${match[2]}\n`;
      const tail = body === undefined ? match[4] ?? '' : `${newline}${newline}${body.replace(/\r\n|\r|\n/g, newline)}${body ? newline : ''}`;
      const closing = body === undefined ? match[3] : match[3].replace(/\r$/, '');
      return `${match[1]}${metadata}${closing}${tail}`;
    });
  }
}
