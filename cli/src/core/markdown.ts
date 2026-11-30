// Split a document into its YAML front matter and body. The single front-matter
// splitter — the parsers here, the validator's style lints, and the MCP's
// splitWeekFile all use it, so they can never disagree about where front matter
// ends. Two deliberate choices:
// - A fence line is exactly `---` with optional trailing spaces/tabs/CR
//   ([ \t\r]*, not \s*), so a `----` rule or a `--- draft` line inside a block
//   scalar never terminates the front matter early.
// - A leading BOM and leading whitespace before the opening fence are tolerated,
//   matching isAsideDir's `trimStart()` intent — a file it accepts also parses.
export function splitFrontMatter(content: string): { yaml: string; body: string; present: boolean } {
  const stripped = content.replace(/^\uFEFF/, '').trimStart();
  const match = stripped.match(/^---[ \t\r]*\n(?:([\s\S]*?)\r?\n)?---[ \t\r]*(?:\n([\s\S]*))?$/);
  if (!match) return { yaml: '', body: content, present: false };
  return { yaml: match[1] ?? '', body: match[2] ?? '', present: true };
}

// Keep newlines and positions while masking Markdown code. Fence lengths and
// inline backtick lengths must match, so code examples never establish links.
const blank = (text: string) => text.replace(/[^\n]/g, ' ');

export function withoutCode(markdown: string): string {
  let fence: { marker: string; length: number; quote: number; listIndent: number } | undefined;
  let listIndent = 0;
  let listQuote = 0;
  let paragraph = false;
  let paragraphQuote = 0;
  let offset = 0;
  const boundaries = new Set<number>([0]);
  const htmlMasked = markdown.replace(/(?<!\\)<(pre|code)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, blank);
  const lines = htmlMasked.split('\n').map(line => {
    const start = offset;
    offset += line.length + 1;
    const quotePrefix = line.match(/^(?: {0,3}>[ \t]?)+/)?.[0] ?? '';
    const quote = (quotePrefix.match(/>/g) ?? []).length;
    const unquoted = line.slice(quotePrefix.length);
    const listPrefix = unquoted.match(/^ {0,3}(?:[-+*]|\d+[.)])[ \t]+/)?.[0] ?? '';
    const leading = unquoted.match(/^ */)?.[0].length ?? 0;
    // New containers start their own inline blocks. An indented continuation
    // of an existing paragraph remains prose: indented code cannot interrupt it.
    if (listPrefix || quote > paragraphQuote || (quote < paragraphQuote && !paragraph)) {
      paragraph = false; boundaries.add(start);
    }
    paragraphQuote = quote;
    // A fence inside a quote or list ends with that container, even when no
    // closing delimiter was written. The following prose still supplies links.
    if (fence && (quote < fence.quote || (fence.listIndent && unquoted.trim() && leading < fence.listIndent))) {
      fence = undefined;
    }
    if (!fence) {
      if (quote !== listQuote) listIndent = 0;
      listQuote = quote;
      if (listPrefix) listIndent = listPrefix.length;
      else if (unquoted.trim() && leading < listIndent) listIndent = 0;
    }
    const container = unquoted.slice(listPrefix.length || (leading >= listIndent ? listIndent : 0));
    const match = container.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (match && match[1][0] === fence.marker && match[1].length >= fence.length && !match[2].trim()) fence = undefined;
      paragraph = false; boundaries.add(start); boundaries.add(offset);
      return blank(line);
    }
    if (match) {
      fence = { marker: match[1][0], length: match[1].length, quote, listIndent };
      paragraph = false; boundaries.add(start); boundaries.add(offset);
      return blank(line);
    }
    if (!container.trim()) {
      paragraph = false; boundaries.add(start); boundaries.add(offset);
      return line;
    }
    if (/^(?: {4}|\t)/.test(container)) {
      if (paragraph) return line;
      boundaries.add(start); boundaries.add(offset);
      return blank(line);
    }
    // Headings and rules have their own inline scope and end a paragraph.
    const rule = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(unquoted);
    const standalone = rule || /^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:=+|-+)[ \t]*$)/.test(container);
    if (rule) listIndent = 0;
    if (standalone) { paragraph = false; boundaries.add(start); boundaries.add(offset); }
    else paragraph = true;
    return line;
  }).join('\n');

  // Code spans can cross soft line breaks within a paragraph, but never pair
  // backticks across separate paragraphs, headings, lists, or code blocks.
  const points = [...boundaries].filter(point => point <= lines.length).sort((a, b) => a - b);
  points.push(lines.length);
  return points.slice(0, -1).map((start, index) => withoutInlineCode(lines.slice(start, points[index + 1]), blank)).join('');
}

const labelCharacter = String.raw`\\[^\r\n]|[^\[\]\\\r\n]|\r?\n(?![ \t]*\r?\n)`;
const labelPattern = String.raw`\[((?:${labelCharacter})*)\]`;
const imageLabelPattern = String.raw`\[((?:${labelCharacter}|\[(?:${labelCharacter})*\])*)\]`;
const rawHtmlAttributes = String.raw`(?:[^"'<>]|"[^"]*"|'[^']*')*`;
const htmlSourceTags = new Set(['img', 'iframe', 'video', 'audio', 'source', 'track']);
const destinationEntities: Readonly<Record<string, string>> = {
  amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', sol: '/', period: '.', colon: ':', quest: '?',
  lpar: '(', rpar: ')', lsqb: '[', rsqb: ']', commat: '@', lowbar: '_', hyphen: '\u2010',
};

function escapedAt(text: string, index: number): boolean {
  let before = index;
  while (text[before - 1] === '\\') before--;
  return (index - before) % 2 === 1;
}

function maskVisibleHtml(markdown: string, codeMasked: string): string | undefined {
  const opening = new RegExp(String.raw`<!--|<(script|style|iframe)(?=[\s/>])${rawHtmlAttributes}>`, 'gi');
  const parts: string[] = [];
  let position = 0, match: RegExpExecArray | null;
  while ((match = opening.exec(codeMasked))) {
    if (escapedAt(markdown, match.index)) continue;
    const tag = match[1];
    const start = tag ? opening.lastIndex : match.index;
    let end: number;
    if (tag) {
      const closing = new RegExp(String.raw`</${tag}\s*>`, 'gi');
      closing.lastIndex = start;
      end = closing.exec(markdown)?.index ?? markdown.length;
    } else {
      const closing = markdown.indexOf('-->', opening.lastIndex);
      end = closing < 0 ? markdown.length : closing + 3;
    }
    parts.push(markdown.slice(position, start), blank(markdown.slice(start, end)));
    position = opening.lastIndex = end;
  }
  if (!parts.length) return;
  parts.push(markdown.slice(position));
  return parts.join('');
}

function referenceProse(markdown: string): string {
  let codeMasked = withoutCode(markdown);
  // A fence marker inside hidden HTML never starts a Markdown code block.
  // Reapply code masking after removing HTML that may have contained one.
  for (let pass = 0; pass < 2; pass++) {
    const maskedHtml = maskVisibleHtml(markdown, codeMasked);
    if (maskedHtml === undefined || maskedHtml === markdown) break;
    markdown = maskedHtml;
    codeMasked = withoutCode(markdown);
  }
  return codeMasked;
}

function linkDestination(text: string, start: number): {value: string; end: number} | undefined {
  if (text[start] === '<') {
    for (let end = start + 1; end < text.length; end++) {
      const char = text[end];
      if (char === '\n' || char === '\r' || char === '<' && !escapedAt(text, end)) return;
      if (char === '>' && !escapedAt(text, end)) return {value: text.slice(start + 1, end), end: end + 1};
    }
    return;
  }
  let depth = 0, end = start;
  for (; end < text.length; end++) {
    const char = text[end];
    if (/\s/.test(char)) break;
    if (char === '\\' && /[^\s]/.test(text[end + 1] ?? '')) { end++; continue; }
    // Bound unmatched nesting so consecutive malformed links cannot keep
    // rescanning arbitrarily far past the candidate.
    if (char === '(' && ++depth > 32) return;
    if (char === ')') { if (depth === 0) break; depth--; }
  }
  if (depth === 0 && (end > start || text[start] === ')')) return {value: text.slice(start, end), end};
}

function referenceLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

function referenceDefinitions(text: string): {definitions: Map<string, string>; prose: string} {
  const definitions = new Map<string, string>();
  const definition = new RegExp(String.raw`^((?: {0,3}>[ \t]?)* {0,3}(?:(?:[-+*]|\d+[.)])[ \t]+)?)${labelPattern}:[ \t]*`, 'gm');
  const title = /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\))$/;
  const parts: string[] = [];
  let position = 0;
  for (const match of text.matchAll(definition)) {
    if (match.index < position) continue;
    const [raw, prefix, name] = match;
    const label = referenceLabel(name);
    if (!label || label.length > 999) continue;
    // A reference definition starts a block or follows another definition.
    // Containers may start their own definition block inside the document.
    if (match.index > 0 && match.index - 1 > position) {
      const prior = text.slice(text.lastIndexOf('\n', match.index - 2) + 1, match.index - 1);
      const priorQuotes = /^(?: {0,3}>[ \t]?)*/.exec(prior)![0];
      const priorText = prior.slice(priorQuotes.length).trim();
      const newQuote = (prefix.match(/>/g)?.length ?? 0) > (priorQuotes.match(/>/g)?.length ?? 0);
      const listItem = /(?:[-+*]|\d+[.)])[ \t]+$/.test(prefix);
      if (priorText && !newQuote && !listItem && !/^#{1,6}(?:[ \t]|$)|^[-=*~_]{3,}$/.test(priorText)) continue;
    }
    let start = match.index + raw.length;
    const continuation = /^(?:\r?\n)(?: {0,3}>[ \t]?)*[ \t]*/.exec(text.slice(start));
    if (continuation) start += continuation[0].length;
    const destination = linkDestination(text, start);
    if (!destination || text[start] === ')' || text.slice(start, destination.end).includes('\n')) continue;
    const lineEnd = text.indexOf('\n', destination.end);
    const end = lineEnd < 0 ? text.length : lineEnd;
    const trailing = text.slice(destination.end, end).trim();
    if (trailing && !title.test(trailing)) continue;
    if (!definitions.has(label)) definitions.set(label, destination.value);
    parts.push(text.slice(position, match.index), blank(text.slice(match.index, end)));
    position = end;
  }
  parts.push(text.slice(position));
  return {definitions, prose: parts.join('')};
}

function decodeDestination(value: string): string | undefined {
  // The renderer keeps an entity-encoded hash literal, even inside a link.
  if (/&#(?:0*35(?!\d)|x0*23(?![\da-f]));?|&num;/i.test(value)) return;
  return value.replace(/&(?:#(x[\da-f]+|\d+);?|([a-z]+);)/gi, (whole, numeric: string | undefined, name: string | undefined) => {
    if (numeric === undefined) {
      const entity = name!.toLowerCase();
      return Object.hasOwn(destinationEntities, entity) ? destinationEntities[entity] : whole;
    }
    const point = numeric[0].toLowerCase() === 'x' ? Number.parseInt(numeric.slice(1), 16) : Number(numeric);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '\uFFFD';
  });
}

function markdownDestination(value: string): string | undefined {
  return value.startsWith('\\#') ? undefined : decodeDestination(unescapeMarkdown(value));
}

function htmlDestination(tag: string, attribute: string): string | undefined {
  const attributes = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'\x60=<>]+)))?/g;
  for (const [, name, quoted, singleQuoted, unquoted] of tag.matchAll(attributes)) {
    if (name.toLowerCase() !== attribute) continue;
    return decodeDestination((quoted ?? singleQuoted ?? unquoted ?? '').trim());
  }
}

// Explicit destinations and remaining prose share code and label masking.
// Keep positions stable for callers scanning bare handles.
export function markdownReferenceText(markdown: string): { destinations: string[]; prose: string } {
  const {definitions, prose} = referenceDefinitions(referenceProse(markdown));
  const destinations: string[] = [];
  const parts: string[] = [];
  let position = 0, htmlAnchor = false, hidden: string | undefined;
  const syntax = new RegExp(String.raw`!${imageLabelPattern}|${labelPattern}|<(\/?)([a-z][\w:-]*)(?=[\s/>])${rawHtmlAttributes}>`, 'gi');
  const consecutiveLabel = new RegExp(labelPattern, 'y');
  const linkEnd = /\s*(?:(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\))\s*)?\)/y;
  const append = (index: number, stop: number) => {
    const text = prose.slice(position, index);
    parts.push(htmlAnchor || hidden ? blank(text) : text, blank(prose.slice(index, stop)));
    position = stop;
    syntax.lastIndex = stop;
  };
  const inlineDestination = (labelEnd: number): number | undefined => {
    if (prose[labelEnd] !== '(') return;
    const padding = /^\s*/.exec(prose.slice(labelEnd + 1))![0].length;
    const destination = linkDestination(prose, labelEnd + 1 + padding);
    if (!destination) return;
    linkEnd.lastIndex = destination.end;
    if (!linkEnd.test(prose)) return;
    const value = markdownDestination(destination.value);
    if (value !== undefined) destinations.push(value);
    return linkEnd.lastIndex;
  };
  const appendLink = (index: number, stop: number, image: boolean) => {
    // A linked image has two independent destinations, one for the image and
    // another for the enclosing link.
    const outer = image && prose[index - 1] === '[' && !escapedAt(prose, index - 1) && prose[stop] === ']'
      ? inlineDestination(stop + 1) : undefined;
    if (outer === undefined) append(index, stop);
    else append(index - 1, outer);
  };
  let match: RegExpExecArray | null;
  while ((match = syntax.exec(prose))) {
    if (escapedAt(prose, match.index)) continue;
    const end = syntax.lastIndex;
    const [, imageLabel, linkLabel, closing, tag] = match;
    if (tag !== undefined) {
      const name = tag.toLowerCase();
      append(match.index, end);
      if (hidden) {
        if (closing && name === hidden) hidden = undefined;
        continue;
      }
      if (closing) {
        if (name === 'a') htmlAnchor = false;
        continue;
      }
      if (name === 'a' || htmlSourceTags.has(name)) {
        const attributes = match[0].slice(name.length + 1);
        const attribute = name === 'a' ? 'href' : 'src';
        const destination = htmlDestination(attributes, attribute);
        if (destination) destinations.push(destination);
        if (name === 'a') htmlAnchor = true;
        if (name === 'video') {
          const poster = htmlDestination(attributes, 'poster');
          if (poster) destinations.push(poster);
        }
      }
      if (['iframe', 'script', 'style', 'pre', 'code'].includes(name)) hidden = name;
      continue;
    }
    if (hidden || htmlAnchor) continue;
    const inlineEnd = inlineDestination(end);
    if (inlineEnd !== undefined) {
      appendLink(match.index, inlineEnd, imageLabel !== undefined);
      continue;
    }
    consecutiveLabel.lastIndex = end;
    const explicit = consecutiveLabel.exec(prose);
    const destination = definitions.get(referenceLabel(explicit?.[1] || (imageLabel ?? linkLabel)));
    if (destination !== undefined) {
      const value = markdownDestination(destination);
      if (value !== undefined) destinations.push(value);
      appendLink(match.index, explicit ? consecutiveLabel.lastIndex : end, imageLabel !== undefined);
    }
  }
  const remaining = prose.slice(position);
  parts.push(htmlAnchor || hidden ? blank(remaining) : remaining);
  return { destinations, prose: maskUriTokens(parts.join('')) };
}

// Hashes embedded in ordinary URI tokens are destinations/fragments, not
// bare record mentions, including query strings such as ?target=#action/id.
export function maskUriTokens(text: string): string {
  return text.replace(/(^|[\s(<{"'\[])([a-z][a-z0-9+.-]*:[^\s<>]+)/gi,
    (_match, boundary: string, token: string) => boundary + ' '.repeat(token.length));
}

// Markdown's backslash escapes for ASCII punctuation, read as the character.
export function unescapeMarkdown(text: string): string {
  return text.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1');
}

function withoutInlineCode(text: string, blank: (text: string) => string): string {
  const ticks = /`+/g;
  let opening: RegExpExecArray | null;
  while ((opening = ticks.exec(text))) {
    const preceding = text.slice(0, opening.index).match(/\\+$/)?.[0].length ?? 0;
    if (preceding % 2) continue;
    const afterOpening = ticks.lastIndex;
    let closing: RegExpExecArray | null;
    while ((closing = ticks.exec(text))) {
      if (closing[0].length !== opening[0].length) continue;
      const end = ticks.lastIndex;
      text = text.slice(0, opening.index) + blank(text.slice(opening.index, end)) + text.slice(end);
      break;
    }
    if (!closing) ticks.lastIndex = afterOpening;
  }
  return text;
}
