import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import { attachSnapshotCompleteTree } from '@agent-device/contracts/snapshot-private-evidence';
import { AppError } from '@agent-device/kernel/errors';
import { readSnapshotViewportSize } from '@agent-device/kernel/rect';
import { expect, test, vi } from 'vitest';
import { ios } from '../snapshot-route.fixtures.ts';
import { bindNativeSimulatorInput } from './bind.ts';
import type { SimulatorContact } from './contact.ts';

const delivered = vi.fn();
vi.mock('./contact.ts', async (original) => ({
  ...(await original<typeof import('./contact.ts')>()),
  prepareSimulatorContact: vi.fn(),
  sendSimulatorContact: vi.fn(async (contact: SimulatorContact) => {
    await contact.beforeDispatch?.();
    delivered(contact.expectedPid, contact.sharingPid);
  }),
}));
const appBundleId = 'dev.host';
const sheet = {
  index: 1,
  parentIndex: 0,
  pid: 42,
  type: 'Other',
  role: 'AXRemoteElement',
  rect: { x: 9, y: 500, width: 372, height: 340 },
};
const copy = {
  index: 2,
  pid: 42,
  type: 'Cell',
  role: 'UIActivityActionHorizontalCell',
  identifier: 'actionGroupCell',
  label: 'Copy',
  rect: { x: 20, y: 200, width: 80, height: 80 },
  hittable: true,
};
const dismiss = {
  index: 3,
  pid: 13,
  type: 'Other',
  role: '_UIPopoverDimmingView',
  identifier: 'PopoverDismissRegion',
  rect: { x: 0, y: 0, width: 390, height: 844 },
  hittable: true,
};
const point = { x: 69, y: 740 };
async function setup(node: typeof copy | typeof dismiss = copy, at = point, stacked = false) {
  delivered.mockClear();
  const nodes = [
    { index: 0, pid: 13, type: 'Other', role: '_UIScenePresentationView' },
    sheet,
    { ...copy, rect: { ...copy.rect, x: 29, y: 700 } },
    dismiss,
    ...(stacked
      ? [
          { ...sheet, index: 4, rect: dismiss.rect },
          { ...node, index: 5 },
        ]
      : []),
  ];
  const nativeHitTest = vi.fn(async () => ({ pid: node.pid, node }));
  const signal = new AbortController().signal;
  const snapshot = (tree: typeof nodes): SnapshotResult =>
    attachSnapshotCompleteTree(
      {
        backend: 'xctest',
        producer: 'simulator-ax-bridge',
        nodes: tree,
        foregroundOwnerApp: { bundleId: appBundleId },
        viewport: readSnapshotViewportSize({ width: 390, height: 844 }),
      },
      tree,
    );
  const captureForegroundOwner = vi.fn(async () => snapshot(nodes));
  const binding = bindNativeSimulatorInput(ios, signal, { nativeHitTest, captureForegroundOwner });
  await binding.pressCapture({ forPress: true, options: { appBundleId } }, appBundleId, signal);
  return {
    nativeHitTest,
    captureForegroundOwner,
    original: snapshot(nodes.slice(0, 4)),
    probe: () =>
      binding.operations.querySelector({
        probe: 'touchReceiver',
        point: at,
        options: { appBundleId },
        targetRect: node.rect,
      }),
    tap: (holdMs = 0) =>
      binding.operations.tapPoint({
        point: at,
        appBundleId,
        options: {
          button: 'primary',
          count: 1,
          intervalMs: 0,
          holdMs,
          jitterPx: 0,
          doubleTap: false,
        },
      }),
  };
}
const refused = { details: { dispatched: 'no' } };
test('Copy checks a local hit twice and separates host and service delivery', async () => {
  const b = await setup();
  await b.probe();
  await b.tap();
  expect(b.nativeHitTest).toHaveBeenCalledTimes(2);
  expect(delivered).toHaveBeenCalledExactlyOnceWith(13, 42);
});
test('dismissal requires a host hit outside the service frame', async () => {
  await expect((await setup(dismiss)).probe()).rejects.toMatchObject(refused);
  const b = await setup(dismiss, { x: 190, y: 400 });
  await b.probe();
  await b.tap();
  expect(delivered).toHaveBeenCalledExactlyOnceWith(13, undefined);
});
test('changed service, other actions and holds cannot dispatch', async () => {
  const b = await setup();
  await b.probe();
  b.nativeHitTest.mockResolvedValue({ pid: 43, node: copy });
  await expect(b.tap()).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
  await expect((await setup({ ...copy, label: 'Send' })).probe()).rejects.toMatchObject(refused);
  const held = await setup();
  await held.probe();
  await expect(held.tap(20)).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
});

const done = {
  ...copy,
  role: '_UIButtonBarButton',
  identifier: '',
  label: 'Done',
  rect: { x: 20, y: 82, width: 36, height: 36 },
};
test('Done uses the top scene origin and the service delivery PID', async () => {
  const b = await setup(done, { x: 38, y: 100 }, true);
  b.captureForegroundOwner.mockRejectedValueOnce(
    new AppError('COMMAND_FAILED', 'transition', { snapshotRefusal: 'remote-content-boundary' }),
  );
  await b.probe();
  b.captureForegroundOwner.mockResolvedValueOnce(b.original);
  await b.tap();
  expect(delivered).toHaveBeenCalledExactlyOnceWith(13, 42);
});

test('Done discloses an already delivered tap if observation fails for another reason', async () => {
  const b = await setup(done, { x: 38, y: 100 }, true);
  await b.probe();
  b.captureForegroundOwner.mockRejectedValueOnce(
    new AppError('COMMAND_FAILED', 'lost owner', {
      snapshotRefusal: 'app-not-running',
      dispatched: 'no',
    }),
  );
  await expect(b.tap()).rejects.toMatchObject({
    details: { dispatched: 'unknown', dispatchedSteps: 1 },
  });
  expect(b.captureForegroundOwner).toHaveBeenCalledTimes(2);
  expect(delivered).toHaveBeenCalledExactlyOnceWith(13, 42);
});
