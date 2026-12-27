import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
import type { Point } from '@agent-device/kernel/snapshot';
import type { NativeAxHit } from './native-ax/hit-test.ts';
import type { AppleSnapshotRoute } from './snapshot-route.ts';

function refuse(reason: string): never {
  throw discloseDispatch(
    new AppError('COMMAND_FAILED', 'Simulator press was not sent: ' + reason, {
      reason: 'simulator_press_unproven',
    }),
    'no',
  );
}

export function bindNativeSimulatorPress(
  device: DeviceInfo,
  signal: AbortSignal,
  route: Pick<AppleSnapshotRoute, 'captureForegroundOwner' | 'nativeHitTest'>,
  runtimeLifetime?: AbortSignal,
): Pick<PlatformRuntimeOperations, 'tapPoint' | 'querySelector' | 'typeText'> {
  async function portraitOwner(app: string, readSignal: AbortSignal, kind: 'press' | 'type') {
    const { prepareSimulatorContact } = await import('./simulator-input/contact.ts');
    await prepareSimulatorContact(readSignal);
    const snapshot = await route.captureForegroundOwner(
      device,
      { options: { appBundleId: app } },
      readSignal,
    );
    const pid = snapshot.nodes?.[0]?.pid;
    if (
      !pid ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      snapshot.foregroundOwnerApp?.bundleId !== app ||
      snapshot.truncated ||
      snapshot.systemSurface ||
      snapshot.targetActivation ||
      !snapshot.viewport ||
      snapshot.viewport.width >= snapshot.viewport.height
    ) {
      if (kind === 'press') refuse('foreground portrait owner is unknown');
      throw discloseDispatch(
        new AppError('COMMAND_FAILED', 'Native input requires a confirmed portrait app.', {
          reason: 'simulator_input_owner_unproven',
        }),
        'no',
      );
    }
    return { snapshot, pid, viewport: snapshot.viewport };
  }

  // The shared press guard compares the measured receiver with the requested target.
  // Bind its reading to one dispatch and recheck the receiver before contact.
  let pending: { point: Point; app: string; hit: NativeAxHit } | undefined;
  return {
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
      const { simulatorAddressFor } = await import('./core/simctl.ts');
      const { sendSimulatorText } = await import('./simulator-input/contact.ts');
      const { pid } = await portraitOwner(app, signal, 'type');
      await sendSimulatorText(
        { udid: simulatorAddressFor(device).udid, expectedPid: pid, signal, runtimeLifetime },
        text,
      );
    },
    querySelector: async (input) => {
      pending = undefined;
      if (input.probe !== 'touchReceiver') return { found: false };
      const app = input.options?.appBundleId;
      if (!app || !route?.nativeHitTest || input.execution?.surface === 'springboard')
        refuse('an app session is required');
      const readSignal = input.signal ? AbortSignal.any([signal, input.signal]) : signal;
      readSignal.throwIfAborted();
      const { snapshot, pid, viewport } = await portraitOwner(app, readSignal, 'press');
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
      if (
        !(
          point.x >= rect.x &&
          point.x < rect.x + rect.width &&
          point.y >= rect.y &&
          point.y < rect.y + rect.height
        )
      )
        refuse('point outside hit');
      const { isSameElement } = await import('./native-ax/hit-test.ts');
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
      const { simulatorAddressFor } = await import('./core/simctl.ts');
      const { sendSimulatorContact } = await import('./simulator-input/contact.ts');
      const { isSameElement } = await import('./native-ax/hit-test.ts');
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
        udid: simulatorAddressFor(device).udid,
        expectedPid: pid,
        points: [
          { ...point, ms: 0 },
          { ...point, ms: 50 },
        ],
        settledScroll: false,
        runtimeLifetime,
        signal,
      });
    },
  };
}
