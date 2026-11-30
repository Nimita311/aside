import { ENTRY_PREAMBLE, splitFrontMatter } from '../../core/parser.js';
import { stringifyYaml } from '../../core/yaml.js';
import { mergeMetadata } from '../../core/metadata.js';

// Reject the one sequence entry content cannot hold: a `---` line followed by a
// ```entry fence is the entry preamble, so embedding it would split the note into
// a phantom entry. Fail loud, before any writes, rather than silently corrupting
// the paper trail. (A bare `---` rule on its own is fine.)
export function validateEntryContent(content: string): void {
  if (ENTRY_PREAMBLE.test(content)) {
    throw new Error(
      'Entry content cannot contain a line "---" immediately followed by a ```entry fence — ' +
      'that two-line sequence is the entry preamble and would be parsed as the start of a new entry.\n' +
      'Hint: keep the "---" and the ```entry fence from being adjacent, then try again. ' +
      'Use a different horizontal rule (*** or ___), indent the example by four spaces, ' +
      'or put a line of text between them. A bare "---" rule on its own is fine.',
    );
  }
}

// Empty link lists read as absent. Existing edits own only the supplied fields.
export function serializeEntryMetadata(
  created: string,
  projectIds: string[],
  actionIds: string[],
  originalMetadata?: string,
  fields: readonly string[] = ['created', 'projects', 'actions'],
): string {
  let metaLines = stringifyYaml({
    created,
    projects: projectIds.length ? projectIds : undefined,
    actions: actionIds.length ? actionIds : undefined,
  }, ['projects', 'actions']);
  if (originalMetadata !== undefined) {
    metaLines = mergeMetadata(originalMetadata, metaLines, fields, `entry ${created}`);
  }
  return metaLines.endsWith('\n') ? metaLines : metaLines + '\n';
}

export function buildEntryBlock(created: string, projects: string[], actions: string[], content: string, newline = '\n'): string {
  const metadata = serializeEntryMetadata(created, projects, actions).replace(/\n/g, newline);
  return `\`\`\`entry${newline}${metadata}\`\`\`${newline}${newline}${content}`;
}

// Render bare entry blocks into a weekly-file body. Per the note design (design/note.md),
// every entry begins with a `---` preamble directly
// attached to its ```entry fence (no blank line between), and consecutive entries are
// separated by one blank line before the preamble (`content\n\n---\n```entry`).
// Each block is trimmed so empty or trailing-whitespace content can't open a gap.
export function renderEntries(blocks: string[], newline = '\n'): string {
  return blocks.map((block) => `---${newline}${block.trim()}`).join(newline + newline);
}

// Split a weekly-file body into bare entry segments — the inverse of renderEntries.
// Uses the shared ENTRY_PREAMBLE (a `---` line followed by a ```entry fence), so a
// bare `---` inside entry content is preserved rather than treated as a boundary.
// Trimming each segment also tolerates the legacy padded-separator format and a
// missing leading preamble, so re-rendering an older file self-heals it.
export function splitEntrySegments(body: string): string[] {
  return body
    .split(ENTRY_PREAMBLE)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// Keep the weekly header byte for byte, including custom metadata and its fences.
export function splitWeekFile(content: string): { frontMatter: string; body: string } | null {
  const { body, present } = splitFrontMatter(content);
  return present ? {frontMatter: content.slice(0, content.length - body.length), body} : null;
}
