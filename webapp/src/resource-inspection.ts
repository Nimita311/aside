import type { ResourceInspection } from '../../cli/src/core/resource-inspection';

type Inspection = Exclude<ResourceInspection, { kind: 'occurrence' }>;

export function renderInspection(value: Inspection): HTMLElement {
  const container = document.createElement('div');
  container.className = 'entity-view';
  const fields = document.createElement('dl');
  fields.className = 'detail-fields';
  const add = (label: string, text: string | undefined) => {
    if (text === undefined) return;
    const name = document.createElement('dt'); name.textContent = label;
    const item = document.createElement('dd'); item.textContent = text;
    fields.append(name, item);
  };
  if (value.kind === 'automation-run') {
    add('Status', value.status);
    add('Started', value.started);
    add('Finished', value.finished);
    add('Error', value.error);
    add('Completion error', value.completionError);
  } else {
    add('Enabled', value.enabled === undefined ? undefined : value.enabled ? 'Yes' : 'No');
    add('Running', value.running == null ? undefined : value.running ? 'Yes' : 'No');
    add('Next run', value.next ?? undefined);
    const schedule = value.schedule;
    if (schedule) {
      if ('at' in schedule) add('Schedule', schedule.at);
      else {
        if ('cron' in schedule) add('Cron', schedule.cron);
        else { add('Recurrence', schedule.rrule); add('Start', schedule.dtstart); }
        add('Time zone', schedule.timezone);
      }
    }
    add('Model', value.definition?.model);
    add('Script', value.definition?.script);
    add('Diagnostic', value.diagnostic);
  }
  container.append(fields);
  return container;
}
