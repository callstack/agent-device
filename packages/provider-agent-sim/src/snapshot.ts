import { resolveIosAxTreeViewport } from '@agent-device/capture-kit/ios-ax-tree';
import { interpretIosNode } from '@agent-device/capture-kit/ios-node-interpretation';
import { createIosSnapshotAcquisition } from '@agent-device/capture-kit/ios-snapshot-acquisition';
import { acquireProviderKeyboard } from '@agent-device/contracts/tap-keyboard-occlusion';
import { AppError } from '@agent-device/kernel/errors';
import { isPositiveFiniteRect } from '@agent-device/kernel/rect';
import { isRecord } from '@agent-device/kernel/record';
import type { RawSnapshotNode, Rect } from '@agent-device/kernel/snapshot';

const roles = new Map([
  ['app', 'Icon'],
  ['button', 'Button'],
  ['heading', 'StaticText'],
  ['image', 'Image'],
  ['key', 'Key'],
  ['link', 'Link'],
  ['text', 'StaticText'],
  ['textfield', 'TextField'],
]);

function invalidSnapshot(): never {
  throw new AppError('COMMAND_FAILED', 'agent-sim did not return a valid accessibility snapshot.');
}

function coordinates(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every(Number.isFinite);
}

function node(element: unknown, index: number): RawSnapshotNode {
  if (!isRecord(element) || typeof element.role !== 'string') return invalidSnapshot();
  const { frame, point, states, label, value, id, role } = element;
  if (!coordinates(frame, 4) || (point !== undefined && !coordinates(point, 2))) {
    return invalidSnapshot();
  }
  if (states !== undefined && !Array.isArray(states)) return invalidSnapshot();
  // A row can activate at its embedded switch. Point actions use the center of the target rect.
  const rect = point
    ? { x: point[0]! - 0.5, y: point[1]! - 0.5, width: 1, height: 1 }
    : { x: frame[0]!, y: frame[1]!, width: frame[2]!, height: frame[3]! };
  return {
    index,
    depth: 0,
    type: 'XCUIElementType' + (roles.get(role) ?? 'Other'),
    label: typeof label === 'string' ? label : undefined,
    value: typeof value === 'string' ? value : undefined,
    identifier: typeof id === 'string' ? id : undefined,
    enabled: !states?.includes('disabled'),
    selected: states?.includes('selected'),
    rect: isPositiveFiniteRect(rect) ? rect : undefined,
  };
}

export function parseSnapshot(output: string, appBundleId?: string) {
  let screen: unknown;
  try {
    screen = JSON.parse(output);
  } catch {
    return invalidSnapshot();
  }
  if (!isRecord(screen) || !Array.isArray(screen.elements)) return invalidSnapshot();
  if (screen.app_not_answering === true || screen.modal_not_answering === true) return undefined;
  if (appBundleId && screen.app !== appBundleId) {
    throw new AppError('COMMAND_FAILED', 'The requested app is not in the foreground.');
  }
  const nodes = screen.elements.map((element: unknown, index: number) =>
    interpretIosNode(node(element, index)),
  );
  return {
    nodes,
    app: typeof screen.app === 'string' ? screen.app : undefined,
    orientation: typeof screen.orientation === 'string' ? screen.orientation : undefined,
  };
}

type Screen = NonNullable<ReturnType<typeof parseSnapshot>>;

export function createSnapshotReader() {
  let last: { orientation: string; rect: Rect } | undefined;
  return async (screen: Screen, measure: () => Promise<string>) => {
    const { orientation, nodes, app } = screen;
    let rect = last && last.orientation === orientation ? last.rect : undefined;
    if (!rect) {
      // The AX list has no viewport. A scale-one screenshot reports its size in screen points.
      const size = /\(([0-9]+)x([0-9]+)\)$/.exec((await measure()).trim());
      rect = { x: 0, y: 0, width: Number(size?.[1]), height: Number(size?.[2]) };
      if (!isPositiveFiniteRect(rect)) {
        throw new AppError('COMMAND_FAILED', 'agent-sim did not report a valid screen size.');
      }
      last = orientation ? { orientation, rect } : undefined;
    }
    return createIosSnapshotAcquisition({
      producer: 'agent-sim-ax',
      ...acquireProviderKeyboard({ nodes, viewport: rect }),
      viewport: resolveIosAxTreeViewport([], rect),
      lineage: app ? { targetId: app } : {},
    });
  };
}
