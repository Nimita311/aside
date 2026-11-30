import { isDeepStrictEqual } from 'node:util';
import { renderYaml } from './yaml.js';
import { isAlias, isMap, isNode, isPair, isSeq, Pair, parseDocument, visit, type Alias, type Document, type Node, type YAMLMap } from 'yaml';

// A record split for an in-place metadata edit: opening fence, YAML, closing
// fence, and the rest, each kept byte for byte.
export const RECORD_FRONT_MATTER = /^(\uFEFF?\s*---[ \t\r]*\n)(?:([\s\S]*?)\n)?(---[ \t\r]*)(\n[\s\S]*)?$/;

// Updates own the declared fields, not the rest of a user's YAML document.
// Parse before any write, including recurrence-history or newly linked records.
export function parseMetadata(source: string, context: string): Document {
  // Some fence captures exclude the separator LF but leave its CR.
  const document = parseDocument(source.replace(/\r(?=\n|$)/g, ''), { intAsBigInt: true });
  if (document.errors.length || !isMap(document.contents)) {
    throw new Error(`Cannot update ${context}: existing metadata must be a valid YAML mapping. Repair it before retrying.`);
  }
  try { document.toJS({ mapAsMap: true }); }
  catch {
    throw new Error(`Cannot update ${context}: existing YAML aliases cannot be resolved. Repair them before retrying.`);
  }
  return document;
}

// A node's value as the reader resolves it: aliases followed, and mappings kept
// as Maps so a collection key is compared rather than stringified.
export function metadataValue(node: unknown, document: Document): unknown {
  return isNode(node) ? node.toJS(document, { mapAsMap: true }) : node;
}

// Clone YAML nodes rather than converting through JS, which loses explicit
// tags and scalar information. Resolve aliases against the original document
// before cloning, and remove copied anchors so they cannot shadow retained ones.
// Expanding a cyclic alias would change its topology, so fail before any write.
export function cloneMetadataNode(target: unknown, document: Document, context: string): Node {
  const active = new Set<unknown>();
  const clone = (node: unknown): unknown => {
    if (!isNode(node) && !isPair(node)) return node;
    if (active.has(node)) {
      throw new Error(`Cannot update ${context}: existing custom aliases reference cyclic metadata that would be replaced. Give those values independent anchors before retrying.`);
    }
    active.add(node);
    let copy;
    if (isAlias(node)) {
      copy = clone(node.resolve(document)) as Node;
      if (node.comment) copy.comment = [copy.comment, node.comment].filter(Boolean).join('\n');
      if (node.commentBefore) copy.commentBefore = [copy.commentBefore, node.commentBefore].filter(Boolean).join('\n');
      if (node.spaceBefore) copy.spaceBefore = true;
    } else {
      copy = node.clone();
      if ('anchor' in copy) delete copy.anchor;
      if (isMap(node) && isMap(copy)) copy.items = node.items.map(item => clone(item) as typeof item);
      else if (isSeq(node) && isSeq(copy)) copy.items = node.items.map(item => clone(item));
      else if (isPair(node) && isPair(copy)) { copy.key = clone(node.key); copy.value = clone(node.value); }
    }
    active.delete(node);
    return copy;
  };
  return clone(target) as Node;
}

// Canonical metadata supplies the same managed-value normalization used for new
// records. Unchanged nodes keep their comments and anchors. Before replacing an
// anchored managed node, preserve aliases' old values so custom fields do not
// silently change along with the field being edited.
export type MetadataField = string | readonly string[];

export function mergeMetadata(source: string, canonical: string, fields: readonly MetadataField[], context: string, pruneEmptyMaps = false): string {
  const document = parseMetadata(source, context);
  const desired = parseMetadata(canonical, 'generated metadata');
  // YAML mapping keys may themselves be aliases. String-key Document methods
  // do not find those pairs, even though the reader resolves them as fields.
  const locate = (path: readonly string[]): {parent?: YAMLMap; pair?: Pair; ancestors: Node[]} => {
    let parent = document.contents;
    const ancestors: Node[] = [];
    for (let index = 0; index < path.length; index++) {
      if (!isMap(parent)) throw new Error(`Cannot update ${context}: existing ${path.slice(0, index).join('.')} must be a YAML mapping. Repair it before retrying.`);
      ancestors.push(parent);
      const pairs = parent.items.filter(pair => metadataValue(pair.key, document) === path[index]);
      if (pairs.length > 1) throw new Error(`Cannot update ${context}: existing metadata repeats ${path.slice(0, index + 1).join('.')} after resolving YAML aliases. Repair the duplicate field before retrying.`);
      if (index === path.length - 1) return {parent, pair: pairs[0], ancestors};
      if (!pairs[0]) return {parent: undefined, pair: undefined, ancestors};
      parent = pairs[0].value as typeof parent;
    }
    throw new Error('Metadata edit path must not be empty.');
  };
  const edits = fields.map(field => {
    const path = typeof field === 'string' ? [field] : field;
    const located = locate(path);
    const exists = desired.hasIn(path);
    const replacement = desired.getIn(path, true);
    const before = metadataValue(located.pair?.value, document);
    const after = metadataValue(replacement, desired);
    return {path, ...located, exists, replacement, changed: !!located.pair !== exists || !isDeepStrictEqual(before, after)};
  });
  const changed = edits.filter(edit => edit.changed);
  if (!changed.length) return source.replace(/\r(?=\n|$)/g, '');
  const removedNodes = new Set<unknown>();
  const affectedAncestors = new Set<unknown>();
  for (const edit of changed) {
    for (const ancestor of edit.ancestors) affectedAncestors.add(ancestor);
    const old = edit.pair?.value;
    if (isNode(old)) visit(old, { Value: (_key, node) => { removedNodes.add(node); } });
    if (!edit.exists && edit.pair) removedNodes.add(edit.pair.key);
  }
  const replacements = new Map<Alias, Node>();
  visit(document, {
    Alias: (_key, node) => {
      if (removedNodes.has(node)) return;
      const target = node.resolve(document);
      if (!removedNodes.has(target) && !affectedAncestors.has(target)) return;
      replacements.set(node, cloneMetadataNode(node, document, context));
    },
  });
  visit(document, { Alias: (_key, node) => replacements.get(node) });
  for (const edit of changed) {
    const pair = edit.pair;
    if (!edit.exists) {
      if (pair && edit.parent) edit.parent.items.splice(edit.parent.items.indexOf(pair), 1);
      continue;
    }
    const old = pair?.value;
    // Canonical nodes also carry the serializer's scalar styles and list layout.
    // Detach any canonical aliases/anchors so they cannot shadow user anchors.
    const replacement = cloneMetadataNode(edit.replacement, desired, 'generated metadata');
    if (isNode(old)) {
      replacement.comment = old.comment;
      replacement.commentBefore = old.commentBefore;
      replacement.spaceBefore = old.spaceBefore;
    }
    if (pair) {
      pair.value = replacement;
      continue;
    }
    const parentPath = edit.path.slice(0, -1);
    const parent = edit.parent ?? locate(edit.path).parent;
    const canonicalParent = parentPath.length ? desired.getIn(parentPath, true) : desired.contents;
    if (!parent || !isMap(canonicalParent)) {
      document.setIn(edit.path, replacement);
      continue;
    }
    // Insert before the next canonical sibling without moving existing pairs.
    const key = edit.path[edit.path.length - 1];
    const keys = canonicalParent.items.map(item => metadataValue(item.key, desired));
    const position = keys.indexOf(key);
    const later = keys.slice(position + 1);
    const before = parent.items.findIndex(item => later.includes(metadataValue(item.key, document)));
    const newKey = cloneMetadataNode(canonicalParent.items[position].key, desired, 'generated metadata');
    parent.items.splice(before < 0 ? parent.items.length : before, 0, new Pair(newKey, replacement));
  }
  if (pruneEmptyMaps) for (const edit of changed) {
    if (edit.exists) continue;
    for (let length = edit.path.length - 1; length > 0; length--) {
      const {parent, pair} = locate(edit.path.slice(0, length));
      if (!parent || !pair || !isMap(pair.value) || pair.value.items.length || pair.value.anchor || pair.value.tag || pair.value.comment || pair.value.commentBefore) break;
      if (isNode(pair.key) && (pair.key.comment || pair.key.commentBefore || ('anchor' in pair.key && pair.key.anchor))) break;
      parent.items.splice(parent.items.indexOf(pair), 1);
    }
  }
  const yaml = renderYaml(document);
  // Also detect aliases inside retained managed nodes whose anchors disappeared.
  // Failing before persistence is preferable to saving an unreadable document.
  const saved = parseMetadata(yaml, context);
  // The caller supplies the enclosing fence separator. Keep a final newline
  // when it belongs to a retained block scalar.
  const withoutFinalNewline = yaml.slice(0, -1);
  const options = {mapAsMap: true} as const;
  if (isDeepStrictEqual(saved.toJS(options), parseMetadata(withoutFinalNewline, context).toJS(options))) return withoutFinalNewline;
  return yaml;
}
