import type { SnapshotOptions } from '@agent-device/contracts/interactor-types';
import { pollUntilSettled } from './poll.ts';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { parseXmlDocumentSync, type XmlNode } from '@agent-device/xml';
import { callVegaToolkit, type VegaDevice } from './automation-toolkit.ts';

const MAX_NODES = 5_000;
const NODE_ELEMENTS = new Set(['window', 'child']);

type VegaSnapshot = {
  nodes: RawSnapshotNode[];
  truncated?: boolean;
  analysis: { rawNodeCount: number; maxDepth: number };
};

export async function snapshotVega(
  device: VegaDevice,
  options: SnapshotOptions = {},
): Promise<VegaSnapshot> {
  const { settled, value: root } = await pollUntilSettled({
    probe: async () => parseVegaPageSource(await readVegaPageSource(device, options.signal)),
    settled: (read) => !hasWindowlessApp(read),
    timeoutMs: WINDOWLESS_APP_WAIT_MS,
    intervalMs: WINDOWLESS_APP_RETRY_MS,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!settled) {
    throw new AppError('COMMAND_FAILED', 'The Vega app on screen reported no window to read', {
      reason: VEGA_SNAPSHOT_REASONS.appWithoutWindow.reason,
      deviceId: device.id,
      hint: 'Take the snapshot again once the screen has settled.',
    });
  }
  return buildVegaSnapshot(root, options);
}

/** Why a Vega capture refuses rather than report what it read. */
const VEGA_SNAPSHOT_REASONS = {
  // The app stayed an entry with no window, so the capture would show its screen as empty.
  appWithoutWindow: { reason: 'vega-app-without-window' },
} as const satisfies ReasonTable<'Vega snapshot'>;

/**
 * The toolkit often answers an app that is on screen as an app entry with no window while it redraws, for
 * several seconds on the Virtual Device; a capture of that would show the screen as empty.
 */
const WINDOWLESS_APP_WAIT_MS = 6_000;
const WINDOWLESS_APP_RETRY_MS = 150;

function hasWindowlessApp(root: XmlNode): boolean {
  return root.children.some(
    (child) =>
      child.name === 'app' && !child.children.some((grandchild) => grandchild.name === 'window'),
  );
}

/** The foreground app's accessibility tree as the Automation Toolkit's XML. */
export async function readVegaPageSource(
  device: VegaDevice,
  signal?: AbortSignal,
): Promise<string> {
  const result = await callVegaToolkit(device, 'getPageSource', {}, signal);
  if (typeof result !== 'string') {
    throw new AppError('COMMAND_FAILED', 'The Vega Automation Toolkit returned no page source', {
      deviceId: device.id,
    });
  }
  return result;
}

export function parseVegaPageSource(xml: string): XmlNode {
  const root = parseXmlDocumentSync(xml)[0];
  if (!root) {
    throw new AppError('COMMAND_FAILED', 'The Vega UI tree is empty');
  }
  return root;
}

function buildVegaSnapshot(root: XmlNode, options: SnapshotOptions): VegaSnapshot {
  const maxDepth = options.depth ?? Number.POSITIVE_INFINITY;
  const interactiveOnly = options.interactiveOnly === true;
  const nodes: RawSnapshotNode[] = [];
  let rawNodeCount = 0;
  let deepest = 0;
  let truncated = false;

  const walk = (element: XmlNode, depth: number, parentIndex: number | undefined): void => {
    if (element.name === 'traits') return;
    let currentParent = parentIndex;
    let childDepth = depth;
    if (NODE_ELEMENTS.has(element.name)) {
      rawNodeCount += 1;
      deepest = Math.max(deepest, depth);
      if (nodes.length >= MAX_NODES) {
        truncated = true;
      } else {
        const node = vegaNode(
          element.attributes,
          { text: textOf(element), traits: traitsOf(element) },
          nodes.length,
          depth,
          parentIndex,
        );
        currentParent = nodes.push(node) - 1;
      }
      childDepth = depth + 1;
    }
    if (childDepth > maxDepth) return;
    for (const child of inScreenOrder(element.children)) walk(child, childDepth, currentParent);
  };
  walk(root, 0, undefined);
  moveFieldIdentityToEditable(nodes);

  return {
    nodes: interactiveOnly ? onlyHittable(nodes) : nodes,
    ...(truncated ? { truncated: true } : {}),
    analysis: { rawNodeCount, maxDepth: deepest },
  };
}

/**
 * The hittable nodes, each reparented to its nearest hittable ancestor. It runs after field identity has
 * moved, so a field keeps the id and label its non-hittable wrapper carried.
 */
function onlyHittable(nodes: readonly RawSnapshotNode[]): RawSnapshotNode[] {
  const keptIndexOf = new Map<number, number | undefined>();
  const kept: RawSnapshotNode[] = [];
  for (const node of nodes) {
    const keptParent =
      node.parentIndex === undefined ? undefined : keptIndexOf.get(node.parentIndex);
    if (node.hittable !== true) {
      keptIndexOf.set(node.index, keptParent);
      continue;
    }
    const { parentIndex: _dropped, ...rest } = node;
    const index = kept.length;
    kept.push({ ...rest, index, ...(keptParent === undefined ? {} : { parentIndex: keptParent }) });
    keptIndexOf.set(node.index, index);
  }
  return kept;
}

/**
 * The toolkit lists siblings in its own order, which can differ from the layout, and a remote press
 * count read from the tree needs layout order: rows top to bottom, then left to right within a row.
 * Siblings whose vertical extents overlap share a row, so a label under its item sorts beside the
 * items rather than after them. A sibling without a numeric position keeps its slot; the placed
 * siblings are sorted into the remaining slots.
 */
function inScreenOrder(children: readonly XmlNode[]): XmlNode[] {
  const placed = children.flatMap((node, slot) => {
    const x = Number(node.attributes.x);
    const y = Number(node.attributes.y);
    const height = Number(node.attributes.height ?? 0);
    const hasPosition =
      node.attributes.x !== undefined &&
      node.attributes.y !== undefined &&
      Number.isFinite(x) &&
      Number.isFinite(y);
    return hasPosition
      ? [{ node, slot, x, y, bottom: y + (Number.isFinite(height) ? height : 0) }]
      : [];
  });
  const rows: (typeof placed)[] = [];
  let sharedBandBottom = Number.NEGATIVE_INFINITY;
  for (const sibling of [...placed].sort((a, b) => a.y - b.y || a.slot - b.slot)) {
    if (rows.length > 0 && sibling.y < sharedBandBottom) {
      rows.at(-1)!.push(sibling);
      // The band every member of the row still shares, not the deepest bottom seen: a full-height
      // background would otherwise claim every sibling below it as one row, leaving x to decide and the
      // tiles reading column by column
      sharedBandBottom = Math.min(sharedBandBottom, sibling.bottom);
    } else {
      rows.push([sibling]);
      sharedBandBottom = sibling.bottom;
    }
  }
  const sorted = rows.flatMap((row) =>
    [...row].sort((a, b) => a.x - b.x || a.y - b.y || a.slot - b.slot),
  );
  const ordered = [...children];
  placed.forEach(({ slot }, index) => {
    ordered[slot] = sorted[index]!.node;
  });
  return ordered;
}

type VegaTraits = ReadonlyMap<string, Readonly<Record<string, string>>>;

function traitsOf(element: XmlNode): VegaTraits {
  const traits = element.children.find((child) => child.name === 'traits');
  return new Map(traits?.children.map((trait) => [trait.name, trait.attributes]));
}

function isPasswordField(traits: VegaTraits): boolean {
  const editable = traits.get('editable');
  // Vega marks a secure field `hidden`, keeping its `inputType` as text.
  return editable?.hidden === 'true' || editable?.inputType === 'password';
}

/**
 * Vega OS 2.0 keeps `showingHintText` true after text is typed into a field that showed a placeholder;
 * only a placeholder leaves the caret at 0.
 */
export function isShowingVegaPlaceholder(
  editable: Readonly<Record<string, string>> | undefined,
): boolean {
  return editable?.showingHintText === 'true' && Number(editable.selectionEnd ?? 0) === 0;
}

function textOf(element: XmlNode): string | undefined {
  const text = element.children.find((child) => child.name === 'text')?.text;
  return text ? text : undefined;
}

/**
 * A React Native `TextInput` reaches Vega as a wrapper that carries its `testID` and accessibility
 * label, around an unlabeled editable child. Selectors, `fill` and focus checks aim at the node that
 * takes text, so the identity moves to the child when it is the wrapper's only editable child.
 */
function moveFieldIdentityToEditable(nodes: RawSnapshotNode[]): void {
  const editablesByParent = new Map<number, RawSnapshotNode[]>();
  for (const node of nodes) {
    if (!node.editable || node.parentIndex === undefined) continue;
    const siblings = editablesByParent.get(node.parentIndex) ?? [];
    siblings.push(node);
    editablesByParent.set(node.parentIndex, siblings);
  }
  for (const [parentIndex, editables] of editablesByParent) {
    const parent = nodes[parentIndex];
    const [node] = editables;
    if (!parent || parent.identifier === undefined || editables.length !== 1) continue;
    if (!node || node.identifier !== undefined) continue;
    node.identifier = parent.identifier;
    if (parent.label !== undefined) node.label = parent.label;
    delete parent.identifier;
    delete parent.label;
  }
}

function vegaNode(
  attributes: Record<string, string>,
  { text, traits }: { text: string | undefined; traits: VegaTraits },
  index: number,
  depth: number,
  parentIndex: number | undefined,
): RawSnapshotNode {
  const width = Number(attributes.width ?? 0);
  const height = Number(attributes.height ?? 0);
  return {
    index,
    type: attributes.role ?? 'view',
    ...textFieldsOf(attributes, { text, traits }),
    ...(attributes.test_id ? { identifier: attributes.test_id } : {}),
    rect: { x: Number(attributes.x ?? 0), y: Number(attributes.y ?? 0), width, height },
    enabled: traits.get('enableable')?.enabled !== 'false',
    ...stateFieldsOf(traits),
    focused: attributes.focused === 'true',
    visibleToUser: width > 0 && height > 0 && attributes.alpha !== '0',
    hittable: attributes.clickable === 'true' || attributes.focusable === 'true',
    depth,
    ...(parentIndex === undefined ? {} : { parentIndex }),
  };
}

function stateFieldsOf(traits: VegaTraits): Pick<RawSnapshotNode, 'checked' | 'selected'> {
  const checkable = traits.get('checkable');
  const switchable = traits.get('switchable');
  const selectable = traits.get('selectable');
  return {
    ...(checkable
      ? { checked: checkable.mixed === 'true' ? 'mixed' : checkable.checked === 'true' }
      : switchable
        ? { checked: switchable.on === 'true' }
        : {}),
    ...(selectable ? { selected: selectable.selected === 'true' } : {}),
  };
}

/**
 * A field's typed text is its value, never its label; a password field's text is reported as neither. A shown
 * placeholder is no value, and labels a field that has no description, so selectors still find it by that text.
 */
function textFieldsOf(
  attributes: Record<string, string>,
  { text, traits }: { text: string | undefined; traits: VegaTraits },
): Pick<
  RawSnapshotNode,
  'label' | 'editable' | 'password' | 'value' | 'hintShowing' | 'placeholder'
> {
  if (attributes.editable !== 'true') {
    const label = attributes.description || text;
    return label ? { label } : {};
  }
  const described = attributes.description ? { label: attributes.description } : {};
  if (isPasswordField(traits)) return { ...described, editable: true, password: true };
  if (isShowingVegaPlaceholder(traits.get('editable'))) {
    return {
      ...(text ? { label: text, placeholder: text } : {}),
      ...described,
      editable: true,
      value: '',
      hintShowing: true,
    };
  }
  return { ...described, editable: true, ...(text ? { value: text } : {}) };
}
