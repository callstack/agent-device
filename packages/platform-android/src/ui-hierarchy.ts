import { androidFieldValue as fieldValue } from '@agent-device/contracts/snapshot';
import {
  type AndroidSystemChromeProvenance,
  isAndroidSystemChromeWindowResourceId,
} from '@agent-device/contracts/android-system-chrome';
import type { Rect } from '@agent-device/kernel/snapshot';
import { parseBounds } from '@agent-device/kernel/bounds';
import { decodeXmlCharacterReferences } from '@agent-device/xml';
import {
  attachAndroidScreenReaderFacts,
  attachAndroidSiblingOrder,
  hostsWebContent,
  type AndroidNode,
  type AndroidScreenReaderFacts,
  type AndroidScrollAxis,
  type AndroidUiHierarchy,
} from './ui-hierarchy-node.ts';

export type { AndroidUiHierarchy } from './ui-hierarchy-node.ts';
export { buildUiHierarchySnapshot } from './ui-hierarchy-builder.ts';
export type {
  AndroidBuiltSnapshot,
  AndroidSnapshotAnalysis,
  AndroidUiHierarchySnapshotOptions,
} from './ui-hierarchy-builder.ts';

export type AndroidRangeInfo = {
  type?: number;
  min: number;
  max: number;
  current: number;
};

/** Parsed node metadata plus status/navigation subtree provenance when present. */
export type AndroidUiNodeMetadata = {
  text: string | null;
  textClipped?: boolean;
  desc: string | null;
  resourceId: string | null;
  packageName: string | null;
  className: string | null;
  bounds: string | null;
  rect?: Rect;
  clickable?: boolean;
  longClickable?: boolean;
  enabled?: boolean;
  visibleToUser?: boolean;
  drawingOrder?: number;
  focusable?: boolean;
  focused?: boolean;
  selected?: boolean;
  /** Helper-only: the accessibility heading flag an app set on the node (API 28 or later). */
  heading?: boolean;
  /** Helper-only: the localized role description an app set beside the class, verbatim. */
  roleDescription?: string;
  /** Helper-only: state description text an app or widget set on the node (API 30 or later). */
  stateDescription?: string;
  /** Helper-only: whether the node exposes AccessibilityNodeInfo.RangeInfo. */
  range?: boolean;
  /** Helper-only: numeric bounds and current value from AccessibilityNodeInfo.RangeInfo. */
  rangeInfo?: AndroidRangeInfo;
  /** Helper-only, present on a checkable control: the checked state of a switch, checkbox, or radio. */
  checked?: boolean;
  password?: boolean;
  editable?: boolean;
  selectionStart?: number;
  selectionEnd?: number;
  /**
   * Helper-only: the `text` attribute is the field's HINT, not its value (an empty input's
   * `getText()` returns the hint on modern Android). Absent in raw uiautomator dumps.
   */
  hintShowing?: boolean;
  /** Helper-only: the field's hint text (API 26 or later), whether or not it is showing. */
  hint?: string;
  scrollable?: boolean;
  canScrollForward?: boolean;
  canScrollBackward?: boolean;
  scrollAxis?: AndroidScrollAxis;
  windowIndex?: number;
  windowType?: number;
  windowLayer?: number;
  windowActive?: boolean;
  windowFocused?: boolean;
  windowRect?: Rect;
  windowRegionRect?: boolean;
  /** Helper-only inputs of the TalkBack order estimate. */
  screenReader?: AndroidScreenReaderFacts;
} & AndroidSystemChromeProvenance;

export type AndroidUiHierarchyEntry = Readonly<{ depth: number; node: AndroidUiNodeMetadata }>;

/** A bar's resource ID marks the whole subtree, including clock and battery leaves with no marker. */
export function* androidUiHierarchyEntries(xml: string): IterableIterator<AndroidUiHierarchyEntry> {
  const chrome: boolean[] = [];
  for (const [token] of xml.matchAll(/<node\b[^>]*>|<\/node>/g)) {
    if (token.startsWith('</node')) {
      chrome.pop();
      continue;
    }
    const node = readAndroidUiNodeMetadata(token);
    const depth = chrome.length;
    const inChrome =
      chrome.at(-1) === true || isAndroidSystemChromeWindowResourceId(node.resourceId);
    if (!token.endsWith('/>')) chrome.push(inChrome);
    yield { depth, node: inChrome ? { ...node, systemChrome: true } : node };
  }
}

function readAndroidUiNodeMetadata(node: string): AndroidUiNodeMetadata {
  const attrs = readNodeAttributes(node);
  const rect = parseBounds(attrs.bounds);
  return {
    ...attrs,
    ...(rect ? { rect } : {}),
  };
}

function readNodeAttributes(node: string): Omit<AndroidUiNodeMetadata, 'rect'> {
  const attrs = parseXmlNodeAttributes(node);
  const getAttr = (name: string): string | null => readXmlAttr(attrs, name);
  const boolAttr = (name: string): boolean | undefined => {
    const raw = getAttr(name);
    if (raw === null) return undefined;
    return raw === 'true';
  };
  const numberAttr = (name: string): number | undefined => {
    const raw = getAttr(name);
    if (raw === null || raw.trim() === '') return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  };
  const axId = numberAttr('ax-id');
  const stateDescriptionRaw = getAttr('state-description');
  const stateDescription = stateDescriptionRaw?.trim() || undefined;
  const range = boolAttr('range');
  const rangeType = numberAttr('range-type');
  const rangeMin = numberAttr('range-min');
  const rangeMax = numberAttr('range-max');
  const rangeCurrent = numberAttr('range-current');
  const rangeInfo: AndroidRangeInfo | undefined =
    rangeMin !== undefined && rangeMax !== undefined && rangeCurrent !== undefined
      ? {
          ...(rangeType === undefined ? {} : { type: rangeType }),
          min: rangeMin,
          max: rangeMax,
          current: rangeCurrent,
        }
      : undefined;
  const metadata: Omit<AndroidUiNodeMetadata, 'rect'> = {
    text: getAttr('text'),
    desc: getAttr('content-desc'),
    resourceId: getAttr('resource-id'),
    packageName: getAttr('package'),
    className: getAttr('class'),
    bounds: getAttr('bounds'),
    clickable: boolAttr('clickable'),
    enabled: boolAttr('enabled'),
    focusable: boolAttr('focusable'),
    focused: boolAttr('focused'),
    password: boolAttr('password'),
    ...scrollAxisAttr(getAttr('scroll-axis')),
    ...(axId === undefined
      ? {}
      : {
          screenReader: {
            axId,
            traversalBefore: numberAttr('traversal-before'),
            traversalAfter: numberAttr('traversal-after'),
            screenReaderFocusable: boolAttr('screen-reader-focusable') === true,
            important: boolAttr('important'),
            focusAction: boolAttr('focus-action') === true,
            stateDescription: Boolean(stateDescriptionRaw),
            collection: boolAttr('collection') === true,
            range: range === true,
          },
        }),
  };
  const setOptional = <Key extends keyof typeof metadata>(
    key: Key,
    value: (typeof metadata)[Key] | undefined,
  ): void => {
    if (value !== undefined) metadata[key] = value;
  };
  setOptional('textClipped', boolAttr('text-clipped'));
  setOptional('longClickable', boolAttr('long-clickable'));
  setOptional('editable', boolAttr('editable'));
  setOptional('selectionStart', numberAttr('selection-start'));
  setOptional('selectionEnd', numberAttr('selection-end'));
  setOptional('hintShowing', boolAttr('hint-showing'));
  setOptional('hint', getAttr('hint') || undefined);
  setOptional('visibleToUser', boolAttr('visible-to-user'));
  setOptional('selected', boolAttr('selected'));
  setOptional('heading', boolAttr('heading'));
  setOptional('roleDescription', getAttr('role-description') || undefined);
  setOptional('stateDescription', stateDescription);
  setOptional('range', range);
  setOptional('rangeInfo', rangeInfo);
  setOptional('checked', boolAttr('checked'));
  setOptional('drawingOrder', numberAttr('drawing-order'));
  setOptional('scrollable', boolAttr('scrollable'));
  setOptional('canScrollForward', boolAttr('can-scroll-forward'));
  setOptional('canScrollBackward', boolAttr('can-scroll-backward'));
  setOptional('windowIndex', numberAttr('window-index'));
  setOptional('windowType', numberAttr('window-type'));
  setOptional('windowLayer', numberAttr('window-layer'));
  setOptional('windowActive', boolAttr('window-active'));
  setOptional('windowFocused', boolAttr('window-focused'));
  setOptional('windowRect', parseBounds(getAttr('window-bounds')));
  setOptional('windowRegionRect', boolAttr('window-region-rect'));
  return metadata;
}

function scrollAxisAttr(value: string | null): { scrollAxis?: AndroidScrollAxis } {
  return value === 'vertical' || value === 'horizontal' ? { scrollAxis: value } : {};
}

function parseXmlNodeAttributes(node: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const start = node.indexOf(' ');
  const end = node.lastIndexOf('>');
  if (start < 0 || end <= start) return attrs;

  const escaped = node.includes('&');
  let cursor = start;
  while (cursor < end) {
    const parsed = readNextXmlAttribute(node, cursor, end);
    if (!parsed) break;
    attrs.set(parsed.name, escaped ? decodeXmlCharacterReferences(parsed.value) : parsed.value);
    cursor = parsed.nextCursor;
  }

  return attrs;
}

type ParsedXmlAttribute = {
  name: string;
  value: string;
  nextCursor: number;
};

function readNextXmlAttribute(
  node: string,
  cursor: number,
  end: number,
): ParsedXmlAttribute | undefined {
  cursor = skipXmlWhitespace(node, cursor, end);
  if (cursor >= end || isXmlNodeEnd(node[cursor])) return undefined;

  const nameStart = cursor;
  cursor = skipXmlAttributeName(node, cursor, end);
  const name = node.slice(nameStart, cursor);
  cursor = skipXmlWhitespace(node, cursor, end);
  if (!name || node[cursor] !== '=') return undefined;
  cursor = skipXmlWhitespace(node, cursor + 1, end);

  const quote = node[cursor];
  if (!isXmlQuote(quote)) return undefined;
  const valueStart = cursor + 1;
  const valueEnd = node.indexOf(quote, valueStart);
  if (valueEnd < 0 || valueEnd >= end) return undefined;
  return {
    name,
    value: node.slice(valueStart, valueEnd),
    nextCursor: valueEnd + 1,
  };
}

function skipXmlAttributeName(value: string, cursor: number, end: number): number {
  while (cursor < end && !isXmlAttributeNameTerminator(value[cursor] ?? '')) {
    cursor += 1;
  }
  return cursor;
}

function skipXmlWhitespace(value: string, cursor: number, end: number): number {
  while (cursor < end && isXmlWhitespace(value[cursor] ?? '')) {
    cursor += 1;
  }
  return cursor;
}

function isXmlNodeEnd(char: string | undefined): boolean {
  return char === '/' || char === '>';
}

function isXmlQuote(char: string | undefined): char is '"' | "'" {
  return char === '"' || char === "'";
}

function isXmlWhitespace(char: string): boolean {
  return char === ' ' || char === '\n' || char === '\r' || char === '\t';
}

function isXmlAttributeNameTerminator(char: string): boolean {
  return char === '=' || char === '/' || char === '>' || isXmlWhitespace(char);
}

function readXmlAttr(attrs: Map<string, string>, name: string): string | null {
  return attrs.get(name) ?? null;
}

export function parseUiHierarchyTree(
  entries: Iterable<AndroidUiHierarchyEntry>,
): AndroidUiHierarchy {
  const root: AndroidUiHierarchy = {
    type: null,
    label: null,
    value: null,
    passiveFacts: {},
    identifier: null,
    packageName: null,
    clickable: false,
    focusable: false,
    depth: -1,
    children: [],
  };
  const stack: AndroidNode[] = [root];
  for (const { depth, node: attrs } of entries) {
    const parent = stack[depth];
    if (!parent) {
      throw new RangeError(
        `Android hierarchy depth ${depth} has no open parent (expected 0 to ${stack.length - 1})`,
      );
    }
    const node = normalizeAndroidUiHierarchyNode(attrs, depth, parent);
    parent.children.push(node);
    stack.length = depth + 1;
    stack.push(node);
  }
  return root;
}

/**
 * The one anti-corruption boundary from helper/API-specific metadata to presentation input.
 * Acquisition-only facts such as API-24 `drawingOrder` deliberately stop here, so adding a helper
 * or Android-version difference cannot silently change snapshot membership downstream.
 */
function normalizeAndroidUiHierarchyNode(
  attrs: AndroidUiNodeMetadata,
  depth: number,
  parent: AndroidNode,
): AndroidUiHierarchy {
  const label = attrs.text || attrs.desc;
  const node = attachAndroidSiblingOrder(
    {
      type: attrs.className,
      label,
      value: androidFieldValue(attrs),
      passiveFacts: {
        contentDescription: attrs.desc && attrs.desc !== label ? attrs.desc : undefined,
        text: label && !attrs.text ? '' : undefined,
        textClipped: attrs.textClipped,
        enabled: attrs.enabled,
        selected: attrs.selected,
        heading: attrs.heading,
        roleDescription: attrs.roleDescription,
        checked: attrs.checked,
        editable: attrs.editable,
        password: attrs.password,
        hintShowing: attrs.hintShowing,
        placeholder: attrs.hint,
        selectionStart: attrs.selectionStart,
        selectionEnd: attrs.selectionEnd,
        clickable: attrs.clickable === true,
        focusable: attrs.focusable === true,
        longClickable: attrs.longClickable,
        scrollable: attrs.scrollable === true,
      },
      identifier: attrs.resourceId,
      packageName: attrs.packageName,
      rect: attrs.rect,
      focused: attrs.focused,
      visibleToUser: attrs.visibleToUser,
      clickable: attrs.clickable === true,
      focusable: attrs.focusable === true,
      scrollable: attrs.scrollable,
      canScrollForward: attrs.canScrollForward,
      canScrollBackward: attrs.canScrollBackward,
      scrollAxis: attrs.scrollAxis,
      webContent: hostsWebContent(parent),
      windowIndex: attrs.windowIndex,
      windowType: attrs.windowType,
      windowLayer: attrs.windowLayer,
      windowActive: attrs.windowActive,
      windowFocused: attrs.windowFocused,
      windowRect: attrs.windowRect,
      windowRegionRect: attrs.windowRegionRect,
      depth,
      parentIndex: undefined,
      children: [],
    },
    attrs.drawingOrder === undefined ? undefined : { parent, order: attrs.drawingOrder },
  );
  return attachAndroidScreenReaderFacts(node, attrs.screenReader);
}

const RANGE_CONTROL_CLASS_PATTERN = /(?:slider|seekbar)/i;

function androidFieldValue(attrs: AndroidUiNodeMetadata): string | null {
  const value = fieldValue({
    type: attrs.className,
    text: attrs.text,
    editable: attrs.editable,
    password: attrs.password,
    hintShowing: attrs.hintShowing,
  });
  if (value !== undefined) return value;
  return androidRangeValue(attrs) ?? null;
}

function androidRangeValue(attrs: AndroidUiNodeMetadata): string | undefined {
  const isRange =
    attrs.rangeInfo !== undefined ||
    attrs.range === true ||
    RANGE_CONTROL_CLASS_PATTERN.test(attrs.className ?? '');
  if (!isRange) return undefined;
  if (attrs.stateDescription) return attrs.stateDescription;
  if (!attrs.rangeInfo) return undefined;
  const { min, max, current } = attrs.rangeInfo;
  if (max > min) {
    return `${Math.round(((current - min) / (max - min)) * 100) || 0}%`;
  }
  return String(current);
}
