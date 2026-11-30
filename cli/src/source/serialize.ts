import { stringifyYaml } from '../core/yaml.js';
import { serializeExistingRecord } from './serialize-existing-record.js';
import { parseActionFile, parseProjectFile, parseArtifactFile } from '../core/parser.js';
import type { ActionFrontMatter, ProjectFrontMatter, ArtifactFrontMatter } from '../core/types.js';
import { applyAutomationEditsToMetadata, type AutomationEdits } from '../core/automation-edits.js';
import { applyRelatedProjectEditsToMetadata, type RelatedProjectEdits } from '../core/link-edits.js';

// Record bodies use the same boundary spacing when printed from parsed data
// and when written for the first time. Existing bodies are preserved on patches.
export function serializeRecord(metadata: string, body: string | undefined): string {
  return '---\n' + metadata + '---\n' + (body ? '\n' + body + '\n' : '');
}

export function serializeAction(fm: ActionFrontMatter, body: string | undefined, file?: string, fields?: readonly string[]): string {
  if (fm.created == null) throw new Error('Saved actions require created.');
  const {name, created, scheduled, timezone, duration, location, calendar, calendar_account, deadline, resolution, delegation, recurrence, occurrence} = fm;
  const canonical = serializeRecord(stringifyYaml({
    name, created, scheduled: scheduled || undefined, timezone: timezone || undefined,
    duration: duration || undefined, location, calendar: calendar || undefined,
    calendar_account: calendar_account || undefined, deadline: deadline || undefined,
    resolution, delegation, recurrence, occurrence,
  }), body);
  return file ? serializeExistingRecord(file, canonical, ['name', 'created', 'scheduled', 'timezone', 'duration', 'location', 'calendar', 'calendar_account', 'deadline', 'resolution', 'recurrence', 'occurrence', 'delegation'], record => parseActionFile(record).value.frontMatter, fields, undefined, body === undefined) : canonical;
}

export function serializeProject(fm: ProjectFrontMatter, body: string | undefined, file?: string, fields?: readonly string[], automationEdits?: AutomationEdits, relatedProjectEdits?: RelatedProjectEdits): string {
  const {name, created, automations, ended, related_projects} = fm;
  const canonical = serializeRecord(stringifyYaml({
    name, created,
    automations: automations && Object.keys(automations).length ? automations : undefined,
    ended: ended || undefined,
    related_projects: related_projects?.length ? related_projects : undefined,
  }), body);
  return file ? serializeExistingRecord(file, canonical, ['name', 'created', 'automations', 'ended', 'related_projects'], record => parseProjectFile(record).value.frontMatter, fields,
    automationEdits || relatedProjectEdits ? source => {
      if (automationEdits) source = applyAutomationEditsToMetadata(source, automationEdits, file);
      if (relatedProjectEdits) source = applyRelatedProjectEditsToMetadata(source, relatedProjectEdits, file);
      return source;
    } : undefined, body === undefined) : canonical;
}

export function serializeAttachments(attachments: string[]): string {
  return stringifyYaml(attachments.length ? {attachments} : {}, ['attachments']);
}

export function serializeArtifact(fm: ArtifactFrontMatter, body: string | undefined, file?: string, fields?: readonly string[]): string {
  const {name, created, attachments} = fm;
  const metadata = stringifyYaml({name, created}) + (attachments?.length ? serializeAttachments(attachments) : '');
  const canonical = serializeRecord(metadata, body);
  return file ? serializeExistingRecord(file, canonical, ['name', 'created', 'attachments'], record => parseArtifactFile(record).value.frontMatter, fields, undefined, body === undefined) : canonical;
}
