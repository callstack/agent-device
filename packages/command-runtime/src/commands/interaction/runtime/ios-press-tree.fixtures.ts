import type { Point, RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { isPositiveFiniteRect } from '@agent-device/kernel/rect';
import {
  presentIosRunnerSnapshot,
  presentIosSnapshot,
} from '@agent-device/capture-kit/ios-snapshot-engine';
import {
  buildIosSnapshotPresentationKey,
  createIosSnapshotRequest,
  deriveIosCaptureHint,
} from '@agent-device/capture-kit/ios-snapshot-planning';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import { createInteractionDevice } from './__tests__/test-utils/index.ts';

export type Shape = Pick<RawSnapshotNode, 'type' | 'label' | 'rect'> & { parent?: number };

export function runnerTree(shapes: readonly Shape[]): RawSnapshotNode[] {
  const nodes: RawSnapshotNode[] = [];
  for (const [index, { parent, ...shape }] of shapes.entries()) {
    const depth = parent === undefined ? 0 : (nodes[parent]!.depth ?? 0) + 1;
    nodes.push({
      index,
      depth,
      ...(parent === undefined ? {} : { parentIndex: parent }),
      ...shape,
      enabled: true,
      hittable: index > 0 && isPositiveFiniteRect(shape.rect),
    });
  }
  return nodes;
}

/** The runner's answer to a snapshot request: a cut one carries the whole tree beside it. */
export function runnerSnapshot(
  tree: RawSnapshotNode[],
  options: { scope?: string; depth?: number; full?: boolean } = {},
) {
  const request = createIosSnapshotRequest({
    interactiveOnly: options.full !== true,
    scope: options.scope,
    depth: options.depth,
  });
  const isWhole = options.scope === undefined && options.depth === undefined;
  const nodes = isWhole ? tree : cutNodes(tree, options);
  return presentIosRunnerSnapshot(
    {
      stage: 'presented',
      presentation: {
        producer: 'apple-runner',
        intent: 'full',
        payload: { nodes, truncated: false },
        ...(isWhole ? {} : { qualityPayload: { nodes: tree, truncated: false, scope: null } }),
      },
      validation: {
        presentationKey: buildIosSnapshotPresentationKey(request),
        viewport: { kind: 'reported', rect: tree[0]!.rect! },
        hittability: { kind: 'available' },
        lineage: { targetId: 'phone' },
        residue: [],
      },
    },
    request,
  ).nodes;
}

export function simulatorSnapshot(
  tree: RawSnapshotNode[],
  limits: { scope?: string; depth?: number; raw?: boolean } = {},
) {
  const request = createIosSnapshotRequest({ interactiveOnly: true, ...limits });
  return presentIosSnapshot(
    {
      stage: 'acquired',
      acquisition: {
        producer: 'simulator-ax-bridge',
        intent: 'full',
        nodes: tree,
        truncated: false,
        viewport: { kind: 'reported', rect: tree[0]!.rect! },
        hint: { ...deriveIosCaptureHint(request), acquisitionIntent: 'full' },
        lineage: { targetId: 'simulator' },
        residue: [],
      },
    },
    request,
  ).nodes;
}

function cutNodes(
  tree: RawSnapshotNode[],
  { scope, depth = Infinity }: { scope?: string; depth?: number },
): RawSnapshotNode[] {
  const start = scope === undefined ? 0 : tree.findIndex((node) => node.label === scope);
  const kept = new Map([[start, 0]]);
  for (const node of tree.slice(start + 1)) {
    if (kept.has(node.parentIndex!) && node.depth! - tree[start]!.depth! <= depth)
      kept.set(node.index, kept.size);
  }
  return [...kept].map(([from, index]) => {
    const { parentIndex, ...node } = tree[from]!;
    return {
      ...node,
      index,
      depth: node.depth! - tree[start]!.depth!,
      ...(index === 0 ? {} : { parentIndex: kept.get(parentIndex!) }),
    };
  });
}

export function pressDevice(
  nodes: RawSnapshotNode[],
  overrides: Parameters<typeof createInteractionDevice>[1] = {},
) {
  const taps: Point[] = [];
  const snapshot = makeSnapshotState(nodes);
  const device = createInteractionDevice(snapshot, {
    ...overrides,
    tap: async (_context, point) => {
      taps.push(point);
      return { ok: true };
    },
  });
  return { device, nodes: snapshot.nodes, taps };
}
