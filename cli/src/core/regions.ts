import { blockHtmlStart, htmlAttributes, listMarker, markdownRegionText, quotePrefix, rawHtmlAttributes } from './markdown.js';
import { NAMED_RESOURCE_ID } from './resource-url.js';

export interface MarkdownRegion {
  id: string;
  kind: 'section' | 'block';
  body: string;
  // Half-open offsets in the original Markdown, including the declaring tags.
  start: number;
  end: number;
}

interface Declaration {
  id: string;
  tag: string;
  start: number;
  openEnd: number;
  region?: MarkdownRegion;
}

const sectionContainer = /^(?:div|details|blockquote|article|aside|section|figure|figcaption|footer|header|main|nav|li|td|th)$/;

// Omit blank lines at the boundaries without de-indenting a list or code block.
function regionBody(source: string): string {
  const first = /^(?:[ \t]*\r?\n)*/.exec(source)![0].length;
  const last = source.trimEnd().length;
  if (last <= first) return '';
  const newline = source.indexOf('\n', last);
  return source.slice(first, newline < 0 ? undefined : newline - Number(source[newline - 1] === '\r'));
}

export function parseRegions(markdown: string): {regions: MarkdownRegion[]; errors: string[]} {
  const regions: MarkdownRegion[] = [], errors: string[] = [];
  if (!/data-region/i.test(markdown)) return {regions, errors};

  // Keep declaration order even for nested regions. A duplicate invalidates
  // every use of the ID so readers never select a different region by accident.
  const declarations = new Map<string, Declaration | null>();
  function declare(tag: string, attributes: string, start: number, openEnd: number): Declaration | undefined {
    const ids: string[] = [];
    for (const [, name, double, single, bare] of attributes.matchAll(htmlAttributes)) {
      if (name.toLowerCase() === 'data-region') ids.push(double ?? single ?? bare ?? '');
    }
    if (!ids.length) return;
    const [id] = ids;
    if (tag !== 'div' && !/^h[1-6]$/.test(tag)) {
      errors.push(`Invalid data-region on <${tag}>. Use a div or h1–h6 heading.`);
    } else if (ids.length !== 1) {
      errors.push(`Multiple data-region attributes on <${tag}>. Specify one region ID.`);
    } else if (!NAMED_RESOURCE_ID.test(id)) {
      errors.push(`Invalid data-region value ${JSON.stringify(id)}. Use letters, numbers, underscores or hyphens.`);
    } else if (declarations.has(id)) {
      if (declarations.get(id)) errors.push(`Duplicate region ID "${id}". Region IDs must be unique within the record.`);
      declarations.set(id, null);
    } else {
      const declaration = {id, tag, start, openEnd};
      declarations.set(id, declaration);
      return declaration;
    }
  }

  const containers: {tag: string; declaration?: Declaration}[] = [];
  const sections: {heading: Declaration; level: number; depth: number}[] = [];
  let openHeading: Declaration | undefined;
  function finishSections(end: number, level = 1, depth = containers.length) {
    while (sections.length) {
      const last = sections[sections.length - 1];
      if (last.depth < depth || last.level < level) break;
      sections.pop();
      const {id, start} = last.heading;
      last.heading.region = {id, start, end, kind: 'section', body: regionBody(markdown.slice(start, end))};
    }
  }

  function closeContainer(start: number, end: number) {
    finishSections(start);
    const block = containers.pop()?.declaration;
    if (block) block.region = {id: block.id, kind: 'block', start: block.start, end,
      body: regionBody(markdown.slice(block.openEnd, start))};
  }

  const text = markdownRegionText(markdown);
  const tags = new RegExp(String.raw`<(\/?)([a-z][\w-]*)(?=[\s/>])(${rawHtmlAttributes})>`, 'gi');
  let tagMatch = tags.exec(text);
  let paragraph: number | undefined;
  let offset = 0;
  const quotes: number[] = [];
  const lists: {depth: number; indent: number}[] = [];
  function leaveContainer(depth: number, start: number) {
    finishSections(start, 1, depth + 1);
    containers.length = depth;
    paragraph = undefined;
  }
  for (const line of markdown.split('\n')) {
    const start = offset;
    offset += line.length + 1;
    const prefix = quotePrefix.exec(line)![0];
    const quote = prefix.split('>').length - 1;
    const rest = line.slice(prefix.length);
    // A heading in a quote or list item neither ends the parent's section
    // nor includes prose following the container. Preserve its Markdown prefix.
    const leading = /^ */.exec(rest)![0].length;
    while (lists.length && (quote !== quotes.length || rest.trim() && leading < lists.at(-1)!.indent)) {
      leaveContainer(lists.pop()!.depth, start);
    }
    while (quotes.length > quote) leaveContainer(quotes.pop()!, start);
    while (quotes.length < quote) {
      quotes.push(containers.length);
      containers.push({tag: '>'});
      paragraph = undefined;
    }
    let listIndent = lists.at(-1)?.indent ?? 0;
    const marker = listMarker.exec(rest.slice(listIndent))?.[0];
    if (marker && text.startsWith(marker, start + prefix.length + listIndent)) {
      listIndent += marker.length;
      lists.push({depth: containers.length, indent: listIndent});
      containers.push({tag: '-'});
      paragraph = undefined;
    }
    const content = rest.slice(listIndent).replace(/\r$/, '');
    const contentStart = start + prefix.length + listIndent;
    // Check heading syntax against the original line. Masking an adjacent
    // link or code span must not invent whitespace after the hashes.
    const heading = /^ {0,3}(?:(#{1,6})(?=[ \t]|$)|(=+|-+)[ \t]*$)/.exec(content);
    if (heading && text.startsWith(heading[0], contentStart)) {
      if (heading[1]) finishSections(start, heading[1].length);
      else if (paragraph !== undefined) finishSections(paragraph, heading[2][0] === '=' ? 1 : 2);
      paragraph = undefined;
    } else if (!content.trim() || blockHtmlStart.test(content) || /^(?: {4}|\t| {0,3}(?:`{3,}|~{3,}|<!--|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$))/.test(content)) {
      paragraph = undefined;
    } else {
      paragraph ??= start;
    }

    // Match tags across line breaks, including quoted attributes containing >.
    while (tagMatch && tagMatch.index < offset) {
      const [raw, closing, name, attributes] = tagMatch;
      const at = tagMatch.index;
      const end = at + raw.length;
      tagMatch = tags.exec(text);
      let before = at;
      while (text[before - 1] === '\\') before--;
      if ((at - before) % 2) continue;
      const tag = name.toLowerCase();
      const boundary = (quote || listIndent) && !markdown.slice(contentStart, at).trim() ? start : at;
      const isHeading = /^h[1-6]$/.test(tag);
      const declaration = closing ? undefined : declare(tag, attributes, isHeading ? boundary : at, end);
      if (sectionContainer.test(tag)) {
        openHeading = undefined;
        if (!closing) containers.push({tag, declaration});
        else if (containers.at(-1)?.tag === tag) closeContainer(boundary, end);
      } else if (isHeading) {
        const level = Number(tag[1]);
        if (!closing) {
          finishSections(boundary, level);
          openHeading = declaration;
        } else if (openHeading?.tag === tag) {
          sections.push({heading: openHeading, level, depth: containers.length});
          openHeading = undefined;
        }
      }
    }
  }

  finishSections(markdown.length, 1, 0);
  for (const declaration of declarations.values()) {
    if (!declaration) continue;
    if (declaration.region) regions.push(declaration.region);
    else errors.push(`Unclosed region "${declaration.id}". Add a matching </${declaration.tag}>.`);
  }
  return {regions, errors};
}
