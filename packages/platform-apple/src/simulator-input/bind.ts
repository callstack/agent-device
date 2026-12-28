import { portraitOwner, inside } from './owner.ts';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
import type { Point } from '@agent-device/kernel/snapshot';
import { simulatorAddressFor } from '../core/simctl.ts';
import { prepareSimulatorContact, sendSimulatorContact, sendSimulatorText } from './contact.ts';
import { scrollOnSimulator } from '../simulator-scroll.ts';
import { isSameElement } from '../native-ax/hit-test.ts';
import type { NativeAxHit } from '../native-ax/hit-test.ts';
import type { AppleSnapshotRoute } from '../snapshot-route.ts';

function refuse(reason: string): never {
  throw discloseDispatch(
    new AppError('COMMAND_FAILED', 'Simulator press was not sent: ' + reason, {
      reason: 'simulator_press_unproven',
    }),
    'no',
  );
}

export function bindNativeSimulatorInput(
  device: DeviceInfo,
  signal: AbortSignal,
  route: Pick<AppleSnapshotRoute, 'captureForegroundOwner' | 'nativeHitTest'>,
  runtimeLifetime?: AbortSignal,
): Pick<PlatformRuntimeOperations, 'tapPoint' | 'querySelector' | 'typeText' | 'scrollDirection'> {
  function target(expectedPid: number) {
    return { udid: simulatorAddressFor(device).udid, expectedPid, signal, runtimeLifetime };
  }
  async function capture(app: string | undefined, readSignal: AbortSignal) {
    await prepareSimulatorContact(readSignal);
    return route.captureForegroundOwner(device, { options: { appBundleId: app } }, readSignal);
  }
  // The shared press guard compares the measured receiver with the requested target.
  // Bind its reading to one dispatch and recheck the receiver before contact.
  let pending: { point: Point; app: string; hit: NativeAxHit } | undefined;
  return {
    scrollDirection: async (input) => {
      pending = undefined;
      return scrollOnSimulator(
        input,
        signal,
        () => capture(input.target?.appBundleId, signal),
        (points, pid) => sendSimulatorContact({ ...target(pid), points, settledScroll: true }),
      );
    },
    typeText: async ({ text, delayMs, options, execution }) => {
      pending = undefined;
      const app = options?.appBundleId;
      if (!app || delayMs !== 0 || execution?.surface === 'springboard') {
        throw discloseDispatch(
          new AppError(
            'UNSUPPORTED_OPERATION',
            'Native typing requires an app session and zero delay.',
          ),
          'no',
        );
      }
      const owner = portraitOwner(await capture(app, signal), app);
      if (!owner)
        throw discloseDispatch(
          new AppError('COMMAND_FAILED', 'Native input requires a confirmed portrait app.', {
            reason: 'simulator_input_owner_unproven',
          }),
          'no',
        );
      const { pid } = owner;
      await sendSimulatorText(target(pid), text);
    },
    querySelector: async (input) => {
      pending = undefined;
      if (input.probe !== 'touchReceiver') return { found: false };
      const app = input.options?.appBundleId;
      if (!app || !route?.nativeHitTest || input.execution?.surface === 'springboard')
        refuse('an app session is required');
      const readSignal = input.signal ? AbortSignal.any([signal, input.signal]) : signal;
      readSignal.throwIfAborted();
      const owner = portraitOwner(await capture(app, readSignal), app);
      if (!owner) refuse('foreground portrait owner is unknown');
      const { snapshot, pid, viewport } = owner;
      const { point } = input;
      if (!(point.x >= 0 && point.x < viewport.width && point.y >= 0 && point.y < viewport.height))
        refuse('foreground portrait owner is unknown');
      const hit = await route.nativeHitTest(device, pid, point, readSignal);
      if (
        !hit ||
        hit.pid !== pid ||
        !hit.node.rect ||
        !(hit.node.label?.trim() || hit.node.identifier?.trim()) ||
        hit.node.enabled === false ||
        hit.node.visibleToUser === false
      )
        refuse('no named app receiver');
      const { rect, identifier, label, type } = hit.node;
      if (!inside(rect, point.x, point.y)) refuse('point outside hit');
      // UIKit can expose a table cell through its accessibility proxy in the tree
      // and the concrete cell in a point hit. Require both names and the same frame.
      const matches = snapshot.nodes?.filter(
        (node) =>
          isSameElement(node, hit.node) ||
          (node.role === 'UITableViewCellAccessibilityElement' &&
            node.type === 'Cell' &&
            hit.node.role === 'UITableViewCell' &&
            !!identifier?.trim() &&
            !!label?.trim() &&
            isSameElement(node, { ...hit.node, role: node.role, type: node.type })),
      );
      if (matches?.length !== 1) refuse('receiver is absent or ambiguous');
      readSignal.throwIfAborted();
      pending = { point, app, hit };
      return {
        found: false,
        touchReceiver: { kind: 'measured', chain: [{ rect, identifier, label, type }] },
      };
    },
    tapPoint: async ({ point, options, appBundleId, execution }) => {
      const proof = pending;
      pending = undefined;
      if (
        !proof ||
        proof.app !== appBundleId ||
        proof.point.x !== point.x ||
        proof.point.y !== point.y ||
        !route?.nativeHitTest
      )
        refuse('no matching live receiver probe');
      if (
        options.button !== 'primary' ||
        options.count !== 1 ||
        options.holdMs ||
        options.doubleTap ||
        options.jitterPx ||
        options.intervalMs ||
        options.surface === 'springboard' ||
        execution?.surface === 'springboard'
      )
        refuse('only single primary taps are supported');
      const { pid, node } = proof.hit;
      const current = await route.nativeHitTest(device, pid, point, signal);
      if (
        !current ||
        current.pid !== pid ||
        !isSameElement(node, current.node) ||
        current.node.enabled === false ||
        current.node.visibleToUser === false
      )
        refuse('receiver changed');
      signal.throwIfAborted();
      await sendSimulatorContact({
        ...target(pid),
        points: [
          { ...point, ms: 0 },
          { ...point, ms: 50 },
        ],
        settledScroll: false,
      });
    },
  };
}
