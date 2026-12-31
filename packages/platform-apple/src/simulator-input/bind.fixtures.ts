import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import { attachSnapshotCompleteTree } from '@agent-device/contracts/snapshot-private-evidence';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { readSnapshotViewportSize } from '@agent-device/kernel/rect';
import { ios } from '../snapshot-route.fixtures.ts';
import { bindNativeSimulatorInput } from './bind.ts';
import { vi, expect } from 'vitest';
import { sendSimulatorContact } from './contact.ts';
vi.mock('./contact.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./contact.ts')>()),
  prepareSimulatorContact: vi.fn(),
  prewarmSimulatorInput: vi.fn(async () => {}),
  sendSimulatorFieldKey: vi.fn(),
  sendSimulatorContact: vi.fn(async (contact: import('./contact.ts').SimulatorContact) => {
    await contact.beforeDispatch?.();
    delivered();
  }),
  sendSimulatorText: vi.fn(),
}));

const delivered = vi.fn<() => void>();
const appBundleId = 'dev.example';
const point = { x: 20, y: 120 };
const rect = { x: 0, y: 100, width: 390, height: 50 };
const node = { index: 0, pid: 13, type: 'Button', identifier: 'row', rect };
const hit = { pid: 13, node };
const probe = {
  probe: 'touchReceiver',
  point,
  options: { appBundleId },
  targetRect: rect,
} as const;
const tap = {
  point,
  appBundleId,
  options: { button: 'primary', count: 1, intervalMs: 0, holdMs: 0, jitterPx: 0, doubleTap: false },
} as const;
function setup(
  nodes: RawSnapshotNode[] = [node],
  complete?: RawSnapshotNode[],
  keyboard: SnapshotResult['keyboard'] = { kind: 'absent', treeBound: true },
  owner = appBundleId,
  size = { width: 390, height: 844 },
) {
  delivered.mockClear();
  vi.mocked(sendSimulatorContact).mockClear();
  const nativeHitTest = vi.fn(
    async (): Promise<import('../native-ax/hit-test.ts').NativeAxHit> => hit,
  );
  const captureForegroundOwner = vi.fn(async () => {
    const snapshot = {
      backend: 'xctest',
      producer: 'simulator-ax-bridge',
      keyboard,
      nodes,
      foregroundOwnerApp: { bundleId: owner },
      viewport: readSnapshotViewportSize(size),
    } as const;
    return complete ? attachSnapshotCompleteTree(snapshot, complete) : snapshot;
  });
  const controller = new AbortController();
  const binding = bindNativeSimulatorInput(ios, controller.signal, {
    captureForegroundOwner,
    nativeHitTest,
  });
  return { ...binding, ...binding.operations, nativeHitTest, captureForegroundOwner, controller };
}
// Every guard shares one reason, so the guard's own words tell the refusals apart.
function refusedBy(reason: string, guard: string) {
  return {
    code: 'COMMAND_FAILED',
    message: expect.stringContaining(guard),
    details: { reason, dispatched: 'no' },
  };
}
const refusal = (guard: string) => refusedBy('simulator_press_unproven', guard);
const gestureRefusal = (guard: string) => refusedBy('simulator_gesture_unproven', guard);

export {
  delivered,
  appBundleId,
  point,
  rect,
  node,
  hit,
  probe,
  tap,
  setup,
  refusal,
  gestureRefusal,
};

const landscape = { width: 844, height: 390, rotation: 'rot90', x: 120, y: 824 } as const;

function panelHold(ms: number) {
  const { x, y, rotation } = landscape;
  return expect.objectContaining({
    rotation,
    points: [
      { x, y, ms: 0 },
      { x, y, ms },
    ],
  });
}

export { landscape, panelHold };
