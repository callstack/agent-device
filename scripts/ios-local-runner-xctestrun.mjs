export function requireSafeRelativePath(relativePath) {
  if (
    typeof relativePath !== 'string' ||
    relativePath.split('/').some((part) => !part || part === '.' || part === '..') ||
    relativePath.includes('\\') ||
    Array.from(relativePath).some((char) => char.charCodeAt(0) < 32)
  ) {
    throw new Error(`Unsafe local runner path: ${relativePath}`);
  }
  return relativePath;
}

const productKeys = new Set([
  'ProductPaths',
  'DependentProductPaths',
  'TestHostPath',
  'TestBundlePath',
  'UITargetAppPath',
]);

const environmentKeys = [
  'EnvironmentVariables',
  'TestingEnvironmentVariables',
  'UITargetAppEnvironmentVariables',
];

// Xcode inserts the Main Thread Checker from the build host's mounted simulator runtime.
const mainThreadChecker =
  /^\/.*\.simruntime\/Contents\/Resources\/RuntimeRoot\/usr\/lib\/libMainThreadChecker\.dylib$/;

/**
 * Returns the xctestrun XML to ship in the local runner archive, given `plutil -convert xml1`
 * output. Xcode's coverage metadata names the build host's source directory, the Main Thread
 * Checker path names its simulator runtime mount, and a TESTROOT on the canonical macOS path
 * carries a `/private` prefix. Every other value keeps its plist type and source text. Throws
 * if the returned plist still names a host-absolute or unsafe path.
 */
export function portableXctestrunXml(xml) {
  const root = parsePlistXml(xml);
  normalizeTestRoot(root);
  for (const info of dictValue(root, 'CodeCoverageBuildableInfos')?.items ?? []) {
    deleteDictValue(info, 'SourceFilesCommonPathPrefix');
  }
  for (const configuration of dictValue(root, 'TestConfigurations')?.items ?? []) {
    for (const target of dictValue(configuration, 'TestTargets')?.items ?? []) {
      dropMainThreadChecker(target);
    }
  }
  validateXctestrunPaths(root);
  return serializePlistXml(root);
}

function normalizeTestRoot(node) {
  for (const child of node.items ?? node.entries?.map((entry) => entry.value) ?? []) {
    normalizeTestRoot(child);
  }
  if (node.tag === 'string')
    node.raw = node.raw.replaceAll('/private__TESTROOT__/', '__TESTROOT__/');
}

function dropMainThreadChecker(target) {
  for (const environmentKey of environmentKeys) {
    const environment = dictValue(target, environmentKey);
    const libraries = dictValue(environment, 'DYLD_INSERT_LIBRARIES');
    if (libraries?.tag !== 'string') continue;
    const kept = decodeXmlText(libraries.raw)
      .split(':')
      .filter((item) => !mainThreadChecker.test(item));
    if (kept.length) libraries.raw = escapeXmlText(kept.join(':'));
    else deleteDictValue(environment, 'DYLD_INSERT_LIBRARIES');
  }
}

function validateXctestrunPaths(node, key) {
  for (const item of node.items ?? []) validateXctestrunPaths(item, key);
  for (const entry of node.entries ?? []) validateXctestrunPaths(entry.value, entry.key);
  if (node.tag === 'string') validateXctestrunPathValue(decodeXmlText(node.raw), key);
}

function validateXctestrunPathValue(value, key) {
  if (productKeys.has(key)) {
    const reference = /^__(?:TESTROOT|TESTHOST)__\/([^:]+)$/.exec(value);
    if (!reference) throw new Error(`Non-relocatable xctestrun product reference: ${key}`);
    requireSafeRelativePath(reference[1]);
    return;
  }
  for (const item of value.split(':')) {
    if (
      item.startsWith('/') &&
      !(key === 'DYLD_INSERT_LIBRARIES' && item === '/usr/lib/libRPAC.dylib')
    ) {
      throw new Error(`Absolute path in xctestrun: ${key}`);
    }
    const reference = /^__[A-Z_]+__\/(.*)$/.exec(item);
    if (reference) requireSafeRelativePath(reference[1]);
  }
}

function dictValue(dict, key) {
  return dict?.entries?.find((entry) => entry.key === key)?.value;
}

function deleteDictValue(dict, key) {
  if (dict?.entries) dict.entries = dict.entries.filter((entry) => entry.key !== key);
}

// A plist tree over the XML that `plutil -convert xml1` writes. Scalars keep their source text,
// so an untouched integer, real, date or data value is written back byte for byte.
const xmlHeader = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0">',
];
const scalarTags = new Set(['string', 'integer', 'real', 'date', 'data']);
const xmlEntities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

class PlistXmlCursor {
  constructor(xml) {
    this.tokens = xml.match(/<[^>]*>|[^<]+/g) ?? [];
    this.index = 0;
  }

  peek() {
    while (/^\s+$/.test(this.tokens[this.index] ?? '')) this.index += 1;
    return this.tokens[this.index];
  }

  next() {
    const token = this.peek();
    this.index += 1;
    return token;
  }

  expect(token) {
    if (this.next() !== token) throw new Error(`Unsupported xctestrun XML: expected ${token}`);
  }

  // Scalar text is read raw, whitespace included.
  text(tag) {
    const token = this.tokens[this.index] ?? '';
    const raw = token.startsWith('<') ? '' : token;
    if (raw) this.index += 1;
    this.expect(`</${tag}>`);
    return raw;
  }
}

function parsePlistXml(xml) {
  const cursor = new PlistXmlCursor(xml);
  for (const line of xmlHeader) cursor.expect(line);
  const root = parsePlistValue(cursor);
  cursor.expect('</plist>');
  if (cursor.peek() !== undefined || root.tag !== 'dict') {
    throw new Error('Unsupported xctestrun XML: expected one top-level dict');
  }
  return root;
}

function parsePlistValue(cursor) {
  const token = cursor.next() ?? '';
  const [, tag, empty] = /^<(\w+)(\/?)>$/.exec(token) ?? [];
  if (tag === 'true' || tag === 'false') {
    if (!empty) cursor.expect(`</${tag}>`);
    return { tag };
  }
  if (scalarTags.has(tag)) return { tag, raw: empty ? '' : cursor.text(tag) };
  if (tag === 'array') return { tag, items: empty ? [] : parsePlistArray(cursor) };
  if (tag === 'dict') return { tag, entries: empty ? [] : parsePlistDict(cursor) };
  throw new Error(`Unsupported xctestrun XML: ${token}`);
}

function parsePlistArray(cursor) {
  const items = [];
  while (cursor.peek() !== '</array>') items.push(parsePlistValue(cursor));
  cursor.next();
  return items;
}

function parsePlistDict(cursor) {
  const entries = [];
  while (cursor.peek() !== '</dict>') {
    cursor.expect('<key>');
    const keyRaw = cursor.text('key');
    entries.push({ key: decodeXmlText(keyRaw), keyRaw, value: parsePlistValue(cursor) });
  }
  cursor.next();
  return entries;
}

function serializePlistXml(root) {
  const lines = [...xmlHeader];
  writePlistValue(root, 0, lines);
  lines.push('</plist>', '');
  return lines.join('\n');
}

function writePlistValue(node, depth, lines) {
  const indent = '\t'.repeat(depth);
  const children = node.items ?? node.entries;
  if (!children) {
    lines.push(
      `${indent}${'raw' in node ? `<${node.tag}>${node.raw}</${node.tag}>` : `<${node.tag}/>`}`,
    );
    return;
  }
  if (!children.length) {
    lines.push(`${indent}<${node.tag}/>`);
    return;
  }
  lines.push(`${indent}<${node.tag}>`);
  for (const child of children) {
    if (node.entries) lines.push(`${indent}\t<key>${child.keyRaw}</key>`);
    writePlistValue(node.entries ? child.value : child, depth + 1, lines);
  }
  lines.push(`${indent}</${node.tag}>`);
}

function decodeXmlText(raw) {
  return raw.replaceAll(/&([a-z]+);|&/g, (match, name) => {
    if (!Object.hasOwn(xmlEntities, name ?? '')) {
      throw new Error(`Unsupported xctestrun XML entity: ${match}`);
    }
    return xmlEntities[name];
  });
}

function escapeXmlText(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
