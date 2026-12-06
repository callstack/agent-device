import type { SnapshotOptions } from '@agent-device/contracts/interactor-types';
import { Deadline, pollUntilSettled } from '@agent-device/host-kit/retry';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { parseXmlDocumentSync, type XmlNode } from '@agent-device/xml';
import { callVegaToolkit, type VegaDevice } from './automation-toolkit.ts';
import { notePageSourceRead, waitUntilPageSourceReadable } from './read-after-select.ts';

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
    deadline: Deadline.fromTimeoutMs(WINDOWLESS_APP_WAIT_MS),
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
  await waitUntilPageSourceReadable(device.id, signal);
  const result = await callVegaToolkit(device, 'getPageSource', {}, signal);
  notePageSourceRead(device.id);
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
          { text: textOf(element), isPassword: isPasswordField(element) },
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
      // why: the band every member of the row still shares, not the deepest bottom seen: a full-height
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

function isPasswordField(element: XmlNode): boolean {
  const traits = element.children.find((child) => child.name === 'traits');
  const editable = traits?.children.find((child) => child.name === 'editable');
  return editable?.attributes.inputType === 'password';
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
  { text, isPassword }: { text: string | undefined; isPassword: boolean },
  index: number,
  depth: number,
  parentIndex: number | undefined,
): RawSnapshotNode {
  const width = Number(attributes.width ?? 0);
  const height = Number(attributes.height ?? 0);
  return {
    index,
    type: attributes.role ?? 'view',
    ...textFieldsOf(attributes, { text, isPassword }),
    ...(attributes.test_id ? { identifier: attributes.test_id } : {}),
    rect: { x: Number(attributes.x ?? 0), y: Number(attributes.y ?? 0), width, height },
    enabled: true,
    focused: attributes.focused === 'true',
    visibleToUser: width > 0 && height > 0 && attributes.alpha !== '0',
    hittable: attributes.clickable === 'true' || attributes.focusable === 'true',
    depth,
    ...(parentIndex === undefined ? {} : { parentIndex }),
  };
}

/** A field's text is its value, never its label; a password field's text is reported as neither. */
function textFieldsOf(
  attributes: Record<string, string>,
  { text, isPassword }: { text: string | undefined; isPassword: boolean },
): Pick<RawSnapshotNode, 'label' | 'editable' | 'password' | 'value'> {
  if (attributes.editable !== 'true') {
    const label = attributes.description || text;
    return label ? { label } : {};
  }
  return {
    ...(attributes.description ? { label: attributes.description } : {}),
    editable: true,
    ...(isPassword ? { password: true } : text ? { value: text } : {}),
  };
}
