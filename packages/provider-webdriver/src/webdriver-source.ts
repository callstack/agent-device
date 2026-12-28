import { androidFieldValue } from '@agent-device/contracts/snapshot';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { parseBounds } from '@agent-device/kernel/bounds';
import { AppError } from '@agent-device/kernel/errors';
import { parseXmlDocumentSync, type XmlNode } from '@agent-device/xml';

export type WebDriverSourceFacts = Readonly<{
  nodes: RawSnapshotNode[];
  roots: readonly WebDriverSourceRootFact[];
}>;

export type WebDriverSourceRootFact = Readonly<{
  type: string;
  rect?: RawSnapshotNode['rect'];
  rectStatus: 'reported' | 'invalid' | 'not-provided';
}>;

type WebDriverSourcePlatform = 'android' | 'ios';

function parseWebDriverSourceRoots(source: string): XmlNode[] {
  try {
    return parseXmlDocumentSync(source);
  } catch (error) {
    throw new AppError(
      'COMMAND_FAILED',
      `Failed to parse WebDriver page source XML: ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      error,
    );
  }
}

function rectFromWebDriverAttributes(
  attrs: Record<string, string>,
): RawSnapshotNode['rect'] | undefined {
  const bounds = parseBounds(attrs.bounds ?? null);
  if (bounds) return bounds;
  const x = numberFromWebDriverAttribute(attrs.x);
  const y = numberFromWebDriverAttribute(attrs.y);
  const width = numberFromWebDriverAttribute(attrs.width);
  const height = numberFromWebDriverAttribute(attrs.height);
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    return undefined;
  }
  return { x, y, width, height };
}

function firstWebDriverAttribute(
  attrs: Record<string, string>,
  names: readonly string[],
): string | undefined {
  for (const name of names) {
    const value = nonEmptyWebDriverAttribute(attrs[name]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function nonEmptyWebDriverAttribute(value: string | undefined): string | undefined {
  return value ? value : undefined;
}

function parseWebDriverBoolean(
  value: string | undefined,
  defaultValue?: boolean,
): boolean | undefined {
  if (value === undefined) return defaultValue;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return defaultValue === undefined ? undefined : false;
}

function isPositiveWebDriverRect(rect: RawSnapshotNode['rect']): boolean {
  return Boolean(rect && rect.width > 0 && rect.height > 0);
}

function numberFromWebDriverAttribute(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function roleFromWebDriverType(type: string, attrs: Record<string, string>): string | undefined {
  return (
    nonEmptyWebDriverAttribute(attrs.class) ??
    nonEmptyWebDriverAttribute(type.replace(/^XCUIElementType/, '').toLowerCase())
  );
}

export function parseWebDriverSourceFacts(
  source: string,
  platform: WebDriverSourcePlatform = 'ios',
): WebDriverSourceFacts {
  const roots = parseWebDriverSourceRoots(source);
  const nodes: RawSnapshotNode[] = [];
  const sourceRoots: WebDriverSourceRootFact[] = [];
  for (const root of roots) {
    appendSourceNodes(nodes, root, undefined, 0, sourceRoots, platform);
  }
  return { nodes, roots: sourceRoots };
}

function appendSourceNodes(
  nodes: RawSnapshotNode[],
  xmlNode: XmlNode,
  parentIndex: number | undefined,
  depth: number,
  sourceRoots: WebDriverSourceRootFact[],
  platform: WebDriverSourcePlatform,
): void {
  const currentIndex = isSourceContainer(xmlNode, platform)
    ? parentIndex
    : appendSourceNode(nodes, xmlNode, parentIndex, depth, sourceRoots, platform);
  const childDepth = currentIndex === parentIndex ? depth : depth + 1;
  for (const child of xmlNode.children) {
    appendSourceNodes(nodes, child, currentIndex, childDepth, sourceRoots, platform);
  }
}

function isSourceContainer(xmlNode: XmlNode, platform: WebDriverSourcePlatform): boolean {
  if (Object.keys(xmlNode.attributes).length === 0) return true;
  const name = xmlNode.name.toLowerCase();
  return platform === 'ios' && (name === 'hierarchy' || name === 'appiumaut');
}

/**
 * The type a source node publishes. UiAutomator2 usually names its tags by class, but a source may
 * emit a generic tag around a `class` attribute; the class is the Android type either way.
 * XCUITest names its element type by tag.
 */
function publishedType(xmlNode: XmlNode, platform: WebDriverSourcePlatform): string {
  if (platform !== 'android') return xmlNode.name;
  return nonEmptyWebDriverAttribute(xmlNode.attributes.class) ?? xmlNode.name;
}

function appendSourceNode(
  nodes: RawSnapshotNode[],
  xmlNode: XmlNode,
  parentIndex: number | undefined,
  depth: number,
  sourceRoots: WebDriverSourceRootFact[],
  platform: WebDriverSourcePlatform,
): number {
  const index = nodes.length;
  const rect = rectFromWebDriverAttributes(xmlNode.attributes);
  const type = publishedType(xmlNode, platform);
  nodes.push(
    sourceNodeFromAttributes(index, type, xmlNode.attributes, parentIndex, depth, rect, platform),
  );
  if (parentIndex === undefined) {
    sourceRoots.push({
      type,
      ...(rect ? { rect } : {}),
      rectStatus: rectStatus(xmlNode.attributes, rect),
    });
  }
  return index;
}

function sourceNodeFromAttributes(
  index: number,
  type: string,
  attrs: Record<string, string>,
  parentIndex: number | undefined,
  depth: number,
  rect: RawSnapshotNode['rect'],
  platform: WebDriverSourcePlatform,
): RawSnapshotNode {
  const iosTraits = platform === 'ios' ? parseIosTraits(attrs.traits) : undefined;
  return {
    index,
    type,
    role: roleFromWebDriverType(type, attrs),
    ...labelFacts(attrs, platform),
    ...(platform === 'android'
      ? androidValueFacts(type, attrs)
      : { value: nonEmptyWebDriverAttribute(attrs.value) }),
    identifier: firstWebDriverAttribute(attrs, ['resource-id', 'id', 'accessibility-id', 'name']),
    ...(platform === 'android' && attrs.package ? { bundleId: attrs.package } : {}),
    rect,
    ...sourceStateFacts(attrs, rect, platform, iosTraits),
    ...nativeStateFacts(type, attrs, platform),
    ...optionalFact('heading', attributeOrIosTrait(attrs.heading, iosTraits, 'Header')),
    ...optionalFact(
      'roleDescription',
      firstWebDriverAttribute(attrs, ['roleDescription', 'role-description']) ??
        (platform === 'android' ? androidRoleDescription(attrs.extras) : undefined),
    ),
    depth,
    parentIndex,
  };
}

/**
 * How a node is named. An Android node is labelled by its text and falls back to the content
 * description only when it has none, as `normalizeAndroidUiHierarchyNode` reads the same
 * attributes for the native helper; a content description beside visible text travels as
 * `contentDescription`, and a node labelled by its description carries an empty `text`. A hinted
 * empty field is labelled by its hint, which is its text. XCUITest names a node by `label`, else
 * `name`.
 */
function labelFacts(
  attrs: Record<string, string>,
  platform: WebDriverSourcePlatform,
): Pick<RawSnapshotNode, 'label' | 'contentDescription' | 'text'> {
  if (platform === 'ios')
    return { label: firstWebDriverAttribute(attrs, ['label', 'text', 'name']) };
  const description = nonEmptyWebDriverAttribute(attrs['content-desc']);
  const text = nonEmptyWebDriverAttribute(attrs.text);
  const label = text ?? description;
  return {
    label,
    ...(description !== undefined && description !== label
      ? { contentDescription: description }
      : {}),
    ...(label !== undefined && text === undefined ? { text: '' } : {}),
  };
}

function androidValueFacts(
  type: string,
  attrs: Record<string, string>,
): Pick<RawSnapshotNode, 'value' | 'placeholder' | 'hintShowing'> {
  const hintShowing = parseWebDriverBoolean(
    attrs['showing-hint'] ?? attrs['hint-showing'] ?? attrs.hintShowing,
  );
  return {
    value: androidFieldValue({
      type,
      text: attrs.text,
      editable:
        parseWebDriverBoolean(attrs.editable) === true || hasAndroidInputType(attrs['input-type']),
      password: parseWebDriverBoolean(attrs.password),
      hintShowing,
    }),
    ...optionalFact('placeholder', nonEmptyWebDriverAttribute(attrs.hint)),
    ...optionalFact('hintShowing', hintShowing),
  };
}

function hasAndroidInputType(value: string | undefined): boolean {
  const inputType = numberFromWebDriverAttribute(value);
  if (
    inputType === undefined ||
    !Number.isInteger(inputType) ||
    inputType < 0 ||
    inputType > 0x7fffffff
  ) {
    return false;
  }
  const inputClass = inputType & 0xf;
  return inputClass >= 1 && inputClass <= 4;
}

function optionalFact<Key extends keyof RawSnapshotNode>(
  key: Key,
  value: RawSnapshotNode[Key] | undefined,
): Partial<Pick<RawSnapshotNode, Key>> {
  const fact: Partial<Pick<RawSnapshotNode, Key>> = {};
  if (value !== undefined) fact[key] = value;
  return fact;
}

/** Android classes that are checkable when the page source names no `checkable` attribute. */
const ANDROID_CHECKABLE_CLASS = /(CheckBox|RadioButton|Switch|ToggleButton|CheckedTextView)$/;

function nativeStateFacts(
  type: string,
  attrs: Record<string, string>,
  platform: WebDriverSourcePlatform,
): Pick<RawSnapshotNode, 'checked' | 'password' | 'editable'> {
  const raw = {
    ...optionalFact('password', parseWebDriverBoolean(attrs.password)),
    ...optionalFact('editable', parseWebDriverBoolean(attrs.editable)),
  };
  const checked = parseWebDriverBoolean(attrs.checked);
  if (platform === 'ios') {
    return { ...raw, ...optionalFact('checked', checked) };
  }
  const checkable = parseWebDriverBoolean(attrs.checkable) ?? ANDROID_CHECKABLE_CLASS.test(type);
  return { ...raw, ...(checkable && checked !== undefined ? { checked } : {}) };
}

function androidRoleDescription(extras: string | undefined): string | undefined {
  const prefix = 'AccessibilityNodeInfo.roleDescription=';
  const entry = extras?.split(';').find((value) => value.startsWith(prefix));
  return nonEmptyWebDriverAttribute(entry?.slice(prefix.length));
}

function sourceStateFacts(
  attrs: Record<string, string>,
  rect: RawSnapshotNode['rect'],
  platform: WebDriverSourcePlatform,
  iosTraits: ReadonlySet<string> | undefined,
): Partial<RawSnapshotNode> {
  const defaultValue = platform === 'android' ? true : undefined;
  const enabled = parseWebDriverBoolean(attrs.enabled, defaultValue);
  const visibleToUser = parseWebDriverBoolean(attrs.displayed ?? attrs.visible, defaultValue);
  if (platform === 'android') {
    return {
      enabled,
      selected: parseWebDriverBoolean(attrs.selected, false),
      focused: parseWebDriverBoolean(attrs.focused, false),
      visibleToUser,
      hittable: visibleToUser === true && enabled === true && isPositiveWebDriverRect(rect),
    };
  }
  return {
    ...optionalFact('enabled', enabled),
    ...optionalFact('selected', attributeOrIosTrait(attrs.selected, iosTraits, 'Selected')),
    ...optionalFact('focused', parseWebDriverBoolean(attrs.focused)),
    ...optionalFact('visibleToUser', visibleToUser),
    ...optionalFact('hittable', parseWebDriverBoolean(attrs.hittable)),
  };
}

/**
 * Appium XCUITest reports selection and the heading flag only as entries in the traits
 * attribute, `traits="Selected, Button"` and `traits="Header, StaticText"`, never as a
 * `selected` or `heading` attribute. An explicit attribute wins alone: it parses on its
 * own and an unparseable value stays unknown. Otherwise the trait publishes `true`, the
 * shape the Apple tree publishes.
 */
function attributeOrIosTrait(
  reported: string | undefined,
  iosTraits: ReadonlySet<string> | undefined,
  trait: 'Header' | 'Selected',
): boolean | undefined {
  return reported === undefined
    ? iosTraits?.has(trait)
      ? true
      : undefined
    : parseWebDriverBoolean(reported);
}

function parseIosTraits(traits: string | undefined): ReadonlySet<string> | undefined {
  return traits === undefined ? undefined : new Set(traits.split(',').map((trait) => trait.trim()));
}

function rectStatus(
  attrs: Record<string, string>,
  rect: RawSnapshotNode['rect'],
): WebDriverSourceRootFact['rectStatus'] {
  const hasBoundsAttribute = attrs.bounds !== undefined;
  const hasCompleteRect = ['x', 'y', 'width', 'height'].every((name) => attrs[name] !== undefined);
  if (!hasBoundsAttribute && !hasCompleteRect) return 'not-provided';
  return isPositiveWebDriverRect(rect) ? 'reported' : 'invalid';
}
