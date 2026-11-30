import { Document, isMap, isSeq, parseDocument, visit } from 'yaml';

interface ScalarContext {
  flow?: boolean;
  version?: '1.1' | '1.2' | 'next';
}

const extendedControls = /[\u007f-\u009f\u2028\u2029]/;
const unpairedSurrogate = /[\ud800-\udfff]/u;

function escapeExtendedControls(text: string): string {
  return text.replace(/[\u007f-\u009f\u2028\u2029]/g, char =>
    '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

// Check both YAML's syntax and implicit types in the context where the string
// will be printed. A comma can be text in a block value and syntax in a flow list.
function isPlainString(value: string, {flow, version}: ScalarContext): boolean {
  if (/[#\[\]{}&*!|>'"%@`\x00-\x1f]/.test(value) || /^[-?,]/.test(value) || value !== value.trim()) return false;
  if (extendedControls.test(value) || unpairedSurrogate.test(value) || (flow && value.includes(','))) return false;
  try {
    const document = parseDocument(flow ? '[' + value + ']' : 'value: ' + value, {version: version ?? '1.2'});
    if (document.errors.length || document.warnings.length) return false;
    const parsed: unknown = document.toJS({mapAsMap: true});
    return flow ? Array.isArray(parsed) && parsed.length === 1 && parsed[0] === value
      : parsed instanceof Map && parsed.get('value') === value;
  } catch {
    return false;
  }
}

export function yamlQuote(value: string, context: ScalarContext = {}): string {
  return isPlainString(value, context) ? value : escapeExtendedControls(JSON.stringify(value));
}

export function renderYaml(document: Document): string {
  // JSON quoting supplies the ASCII escapes. YAML also needs escapes for C1
  // controls, which JSON.stringify emits literally.
  visit(document, {
    Scalar(_key, node) {
      if (typeof node.value === 'string' && (extendedControls.test(node.value) || unpairedSurrogate.test(node.value))) {
        node.type = 'QUOTE_DOUBLE';
      }
    },
  });
  return escapeExtendedControls(document.toString({lineWidth: 0, flowCollectionPadding: false, doubleQuotedAsJSON: true}));
}

// Create managed fields in the same style for a new record or a patch. A patch
// transplants these nodes into the existing YAML document.
export function createYamlDocument(value: object, flowLists: readonly string[] = []): Document {
  const document = new Document(value);
  for (const field of flowLists) {
    const list = document.get(field, true);
    if (isSeq(list)) list.flow = true;
  }
  visit(document, {
    Scalar(_key, node, path) {
      if (typeof node.value !== 'string') return;
      const flow = path.some(parent => (isMap(parent) || isSeq(parent)) && parent.flow);
      if (!isPlainString(node.value, {flow})) node.type = 'QUOTE_DOUBLE';
    },
  });
  return document;
}

export function stringifyYaml(value: object, flowLists: readonly string[] = []): string {
  return renderYaml(createYamlDocument(value, flowLists));
}
