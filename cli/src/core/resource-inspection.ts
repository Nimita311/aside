import type { AutomationSchedule } from './automation.js';

export type ResourceInspection =
  | { kind: 'occurrence'; actionId: string }
  | {
    kind: 'automation' | 'delegation'; name: string; schedule?: AutomationSchedule;
    enabled?: boolean; next?: string | null; running?: boolean | null;
    definition?: { model?: string; script?: string }; diagnostic?: string;
  }
  | {
    kind: 'automation-run'; id: string; name: string; status: string;
    started: string; finished?: string; error?: string; completionError?: string;
  };
