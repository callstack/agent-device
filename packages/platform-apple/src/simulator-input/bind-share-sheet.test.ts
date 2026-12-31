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
async function setup(
  node: typeof copy | typeof dismiss = copy,
  at = point,
  stacked: boolean | 'picker' = false,
  frame = sheet.rect,
) {
  delivered.mockClear();
  const nodes = [
    { index: 0, pid: 13, type: 'Other', role: '_UIScenePresentationView' },
    stacked === 'picker'
      ? { ...sheet, pid: node.pid, rect: dismiss.rect }
      : { ...sheet, rect: frame },
    stacked === 'picker'
      ? node
      : { ...(node.role === copy.role ? node : copy), rect: { ...copy.rect, x: 29, y: 700 } },
    dismiss,
    ...(stacked === true
      ? [
          { ...sheet, index: 4, pid: node.pid, rect: dismiss.rect },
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
    appOnly: snapshot(nodes.slice(0, 1)),
    original: snapshot(nodes.slice(0, 4)),
    view: snapshot(nodes),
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
function refusal(guard: string) {
  return {
    code: 'COMMAND_FAILED',
    message: expect.stringContaining(guard),
    details: { reason: 'simulator_press_unproven', dispatched: 'no' },
  };
}
test('Copy checks a local hit twice and separates host and service delivery', async () => {
  const b = await setup();
  await b.probe();
  await b.tap();
  expect(b.nativeHitTest).toHaveBeenCalledTimes(2);
  expect(delivered).toHaveBeenCalledExactlyOnceWith(13, 42);
});
test('dismissal requires a host hit outside the service frame', async () => {
  await expect((await setup(dismiss)).probe()).rejects.toMatchObject(
    refusal('unverified share sheet action'),
  );
  const b = await setup(dismiss, { x: 190, y: 400 });
  await b.probe();
  await b.tap();
  expect(delivered).toHaveBeenCalledExactlyOnceWith(13, undefined);
});
test('dismissal refuses a service whose frame has no bounds', async () => {
  const at = { x: 190, y: 400 };
  const b = await setup(dismiss, at, false, { ...sheet.rect, height: Infinity });
  await expect(b.probe()).rejects.toMatchObject(refusal('no share sheet proof'));
  expect(delivered).not.toHaveBeenCalled();
});
test('changed service, other actions and holds cannot dispatch', async () => {
  const b = await setup();
  await b.probe();
  b.nativeHitTest.mockResolvedValue({ pid: 43, node: copy });
  await expect(b.tap()).rejects.toMatchObject(refusal('receiver changed'));
  expect(delivered).not.toHaveBeenCalled();
  await expect((await setup({ ...copy, label: 'Send' })).probe()).rejects.toMatchObject(
    refusal('unverified share sheet action'),
  );
  const held = await setup();
  await held.probe();
  await expect(held.tap(20)).rejects.toMatchObject(refusal('support a single tap only'));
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

test('Files navigation tracks host, sharing service and picker separately', async () => {
  const picker = { ...done, pid: 91, label: 'Cancel' };
  const at = { x: 38, y: 100 };
  const cancel = await setup(picker, at, true);
  const browse = await setup(
    {
      ...picker,
      label: 'Browse',
      role: 'UIAccessibilityBackButtonElement',
      identifier: 'BackButton',
    },
    at,
    true,
  );
  const open = await setup({ ...copy, label: 'Save to Files' });
  open.captureForegroundOwner.mockResolvedValueOnce(browse.view);
  browse.captureForegroundOwner.mockResolvedValueOnce(cancel.view);
  cancel.captureForegroundOwner.mockResolvedValueOnce(cancel.original);
  for (const step of [open, browse, cancel]) {
    await step.probe();
    await step.tap();
  }
  expect(delivered.mock.calls).toEqual([
    [13, 42],
    [13, 91],
    [13, 91],
  ]);
});

test('the picker cannot save or switch services while browsing', async () => {
  const at = { x: 38, y: 100 };
  const picker = { ...done, pid: 91 };
  const save = await setup(
    { ...picker, label: 'Save', identifier: 'DOCPicker.actionButton' },
    at,
    true,
  );
  await expect(save.probe()).rejects.toMatchObject(refusal('unverified share sheet action'));
  const other = await setup({ ...picker, pid: 92, label: 'Cancel' }, at, true);
  const b = await setup(
    {
      ...picker,
      label: 'Browse',
      role: 'UIAccessibilityBackButtonElement',
      identifier: 'BackButton',
    },
    at,
    true,
  );
  b.captureForegroundOwner.mockResolvedValueOnce(other.view);
  await b.probe();
  await expect(b.tap()).rejects.toMatchObject({
    details: { dispatched: 'unknown', reason: 'share_sheet_navigation_unconfirmed' },
  });
  expect(delivered).toHaveBeenCalledExactlyOnceWith(13, 91);
});

test('standalone picker verifies return to the host app after a single Cancel', async () => {
  const cancel = { ...done, pid: 91, label: 'Cancel' };
  const b = await setup(cancel, { x: 38, y: 100 }, 'picker');
  await b.probe();
  b.captureForegroundOwner.mockResolvedValueOnce(b.appOnly);
  await b.tap();
  expect(delivered).toHaveBeenCalledExactlyOnceWith(13, 91);
  expect(b.captureForegroundOwner).toHaveBeenCalledTimes(2);
});

test('picker navigation waits for the selected tab without repeating the touch', async () => {
  const tab = { ...done, pid: 91, role: '_UITabButton', label: 'Browse' };
  const selected = { ...tab, selected: true };
  const at = { x: 38, y: 100 };
  const after = await setup(selected, at, 'picker');
  const b = await setup(tab, at, 'picker');
  await b.probe();
  b.captureForegroundOwner.mockResolvedValueOnce(b.view).mockResolvedValueOnce(after.view);
  await b.tap();
  expect(delivered).toHaveBeenCalledExactlyOnceWith(13, 91);
  expect(b.captureForegroundOwner).toHaveBeenCalledTimes(3);
});
