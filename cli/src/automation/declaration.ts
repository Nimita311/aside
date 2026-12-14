import { mapping, validateDefinition, type AutomationDeclarations } from '../core/automation.js';
import { compileSchedule } from './schedule.js';

// Authoring validates the whole replacement before any record is written.
// Reads preserve invalid declarations from direct edits for diagnosis and repair.
export function assertAutomationDeclarations(value: unknown, projectExists?: (id: string) => boolean): AutomationDeclarations {
  const declarations = mapping(value, 'automations');
  return Object.fromEntries(Object.entries(declarations).map(([name, raw]) => {
    if (!name.trim() || name.includes('\0')) throw new Error('Automation names must be nonblank text');
    try {
      const definition = validateDefinition(raw, projectExists);
      compileSchedule(definition.schedule);
      return [name, definition];
    }
    catch (error) { throw new Error(`automations.${name}: ${(error as Error).message}`); }
  }));
}
