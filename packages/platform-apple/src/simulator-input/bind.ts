import { createFoldHelper } from '../foldable/fold-helper.ts';
import type { NATIVE_PHONE_INPUT } from '../simulator-native-only.ts';
import { nativeGestures } from './gestures.ts';
import { readSnapshotCompleteTree } from '@agent-device/contracts/snapshot-private-evidence';
import type {
  CaptureSnapshotInput,
  SnapshotResult,
} from '@agent-device/contracts/snapshot-runtime';
import { portraitOwner, inside } from './owner.ts';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  AppError,
  KEYBOARD_DISMISS_REASONS,
  discloseDispatch,
  discloseDispatchAfterSteps,
} from '@agent-device/kernel/errors';
import type { Point } from '@agent-device/kernel/snapshot';
import { simulatorAddressFor } from '../core/simctl.ts';
import {
  MAX_CONTACT_DURATION_MS,
  prepareSimulatorContact,
  prewarmSimulatorInput,
  sendSimulatorContact,
  sendSimulatorText,
  sendSimulatorFieldKey,
  requestSimulatorAlert,
  validateSimulatorText,
} from './contact.ts';
import { scrollOnSimulator } from '../simulator-scroll.ts';
import { isSameElement } from '../native-ax/hit-test.ts';
import type { NativeAxHit } from '../native-ax/hit-test.ts';
import type { AppleSnapshotRoute } from '../snapshot-route.ts';

function refuse(reason: string): never {
  throw discloseDispatch(
    new AppError('COMMAND_FAILED', 'Simulator input was not sent: ' + reason, {
      reason: 'simulator_press_unproven',
    }),
    'no',
  );
}

export function bindNativeSimulatorInput(
  device: DeviceInfo,
  signal: AbortSignal,
  route: Pick<
    AppleSnapshotRoute,
    'captureForegroundOwner' | 'nativeHitTest' | 'prepareNativeReader'
  >,
  runtimeLifetime?: AbortSignal,
): {
  operations: Pick<PlatformRuntimeOperations, (typeof NATIVE_PHONE_INPUT)[number]>;
  prewarmInput(device: DeviceInfo): void;
  pressCapture(
    input: CaptureSnapshotInput,
    app: string,
    signal: AbortSignal,
  ): Promise<SnapshotResult>;
} {
  function prepareSender(readyDevice: DeviceInfo) {
    if (runtimeLifetime)
      void prewarmSimulatorInput(simulatorAddressFor(readyDevice).udid, runtimeLifetime).catch(
        () => {},
      );
  }
  function target(expectedPid: number) {
    return { udid: simulatorAddressFor(device).udid, expectedPid, signal, runtimeLifetime };
  }
  async function capture(app: string | undefined, readSignal: AbortSignal) {
    await prepareSimulatorContact(readSignal);
    return route.captureForegroundOwner(device, { options: { appBundleId: app } }, readSignal);
  }
  async function receiver(
    app: string,
    point: Point,
    readSignal: AbortSignal,
    prior?: SnapshotResult,
  ) {
    const owner = portraitOwner(prior ?? (await capture(app, readSignal)), app);
    if (!owner || !route.nativeHitTest) refuse('foreground portrait owner is unknown');
    const { snapshot, pid, viewport } = owner;

    if (!(point.x >= 0 && point.x < viewport.width && point.y >= 0 && point.y < viewport.height))
      refuse('foreground portrait owner is unknown');
    const hit = await route.nativeHitTest(device, pid, point, readSignal);
    if (
      !hit ||
      (hit.pid !== pid &&
        (!prior ||
          hit.node.role !== 'WebAccessibilityObjectWrapper' ||
          hit.node.type !== 'Button')) ||
      !hit.node.rect ||
      !(hit.node.label?.trim() || hit.node.identifier?.trim()) ||
      hit.node.enabled === false ||
      hit.node.visibleToUser === false
    )
      refuse('no named app receiver');
    const { rect, identifier, label } = hit.node;
    if (!inside(rect, point.x, point.y)) refuse('point outside hit');
    // UIKit can expose a table cell through its accessibility proxy in the tree
    // and the concrete cell in a point hit. Require both names and the same frame.
    // Interactive presentation can hide duplicate receivers. Compare the complete acquisition.
    const tree = prior ? readSnapshotCompleteTree(snapshot) : snapshot.nodes;
    const matches = tree?.filter(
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
    const matched = matches[0]!;
    if ((matched.pid ?? pid) !== hit.pid) refuse('receiver process changed');
    if (hit.pid !== pid && matched.hittable !== true) refuse('web button is outside its page');
    readSignal.throwIfAborted();

    return { hit, rect, nodes: snapshot.nodes, matched, ownerPid: pid };
  }
  async function identifiedReceiver(app: string, point: Point, identifier: string) {
    const { hit, nodes, matched } = await receiver(app, point, signal);
    if (
      matched.identifier !== identifier ||
      nodes?.filter((n) => n.identifier === identifier).length !== 1
    )
      refuse('target changed or is ambiguous');
    return { hit, matched };
  }
  async function press(point: Point, hit: NativeAxHit, durationMs: number, ownerPid = hit.pid) {
    if (!route.nativeHitTest) refuse('receiver probe is unavailable');
    const { pid, node } = hit;
    await sendSimulatorContact({
      // WebContent owns the AX button. The app still receives the physical contact.
      ...target(ownerPid),
      beforeDispatch: async () => {
        const current = await route.nativeHitTest?.(device, ownerPid, point, signal);
        if (
          !current ||
          current.pid !== pid ||
          !isSameElement(node, current.node) ||
          current.node.enabled === false ||
          current.node.visibleToUser === false
        )
          refuse('receiver changed');
        signal.throwIfAborted();
      },
      points: [
        { ...point, ms: 0 },
        { ...point, ms: durationMs },
      ],
      settledScroll: false,
    });
  }
  // The shared press guard compares the measured receiver with the requested target.
  // Bind its reading to one dispatch and recheck the receiver before contact.
  let pending:
    | { app: string; snapshot: SnapshotResult; at: number }
    | { point: Point; app: string; hit: NativeAxHit; ownerPid: number }
    | undefined;
  async function keyboardOwner(
    input: Parameters<PlatformRuntimeOperations['keyboardEnter']>[0],
    enter: boolean,
  ) {
    pending = undefined;
    const app = input.options?.appBundleId;
    if (!app || input.execution?.surface === 'springboard') refuse('an app session is required');
    if (enter) await prepareSimulatorContact(signal);
    const snapshot = await route.captureForegroundOwner(
      device,
      { options: { appBundleId: app } },
      signal,
    );
    const owner = portraitOwner(snapshot, app);
    if (!owner) refuse('foreground portrait owner is unknown');
    return owner;
  }
  function keyboardVisible({ keyboard }: SnapshotResult) {
    if (
      !keyboard ||
      !('treeBound' in keyboard) ||
      !keyboard.treeBound ||
      !['visible', 'derived', 'absent'].includes(keyboard.kind)
    )
      throw discloseDispatch(
        new AppError(
          'OBSERVATION_UNAVAILABLE',
          'Could not determine whether the software keyboard is visible.',
        ),
        'no',
      );
    return keyboard.kind !== 'absent';
  }
  function focusedField({ nodes }: SnapshotResult) {
    const fields = nodes?.filter(
      (n) => n.focused && (n.type === 'TextField' || n.type === 'SecureTextField'),
    );
    const field = fields?.[0];
    if (
      !field?.identifier?.trim() ||
      fields?.length !== 1 ||
      field.enabled === false ||
      nodes?.filter((n) => n.identifier === field.identifier).length !== 1
    )
      return;
    return { identifier: field.identifier, secure: field.type === 'SecureTextField' };
  }
  async function alert(
    action: import('@agent-device/contracts/alert-contract').AlertAction,
    input: import('@agent-device/contracts/alert-runtime').AlertRuntimeInput,
  ) {
    pending = undefined;
    const { nativeAlert } = await import('./alerts.ts');
    return nativeAlert(action, input, signal, (app, choice) =>
      requestSimulatorAlert(
        { udid: simulatorAddressFor(device).udid, signal, runtimeLifetime },
        app,
        choice,
      ),
    );
  }
  return {
    prewarmInput: (readyDevice) => {
      void route.prepareNativeReader?.(readyDevice, signal).catch(() => {});
      prepareSender(readyDevice);
    },
    pressCapture: async (input, app, readSignal) => {
      pending = undefined;
      prepareSender(device);
      const [{ snapshot, at }] = await Promise.all([
        route
          .captureForegroundOwner(device, input, readSignal)
          .then((snapshot) => ({ snapshot, at: performance.now() })),
        prepareSimulatorContact(readSignal),
      ]);
      if (readSnapshotCompleteTree(snapshot) && portraitOwner(snapshot, app))
        pending = { app, snapshot, at };
      const { foregroundOwnerApp: _owner, ...result } = snapshot;
      return result;
    },
    operations: {
      home: () => createFoldHelper(device).pressHome(1, signal),
      appSwitcher: () => createFoldHelper(device).pressHome(2, signal),
      readAlert: (input) => alert('get', input),
      awaitAlert: (input) => alert('wait', input),
      acceptAlert: (input) => alert('accept', input),
      dismissAlert: (input) => alert('dismiss', input),
      ...nativeGestures(
        (app) => {
          pending = undefined;
          return capture(app, signal);
        },
        (pid, points) => sendSimulatorContact({ ...target(pid), points, settledScroll: false }),
      ),
      keyboardStatus: async (input) => ({
        kind: 'keyboard',
        visible: keyboardVisible((await keyboardOwner(input, false)).snapshot),
      }),
      keyboardDismiss: async (input) => {
        const { pid, snapshot } = await keyboardOwner(input, false);
        if (!keyboardVisible(snapshot))
          return { kind: 'mechanism', wasVisible: false, visible: false, dismissed: false };
        const field = focusedField(snapshot);
        const key = (readSnapshotCompleteTree(snapshot) ?? snapshot.nodes)?.find(
          (n) => n.type === 'Key' && n.hittable && n.rect,
        )?.rect;
        if (!field || !key)
          throw discloseDispatch(
            new AppError(
              'UNSUPPORTED_OPERATION',
              'The iPhone cannot dismiss this keyboard automatically.',
              {
                reason: KEYBOARD_DISMISS_REASONS.unavailable.reason,
                hint: 'Press a visible control that ends editing, then check keyboard status.',
              },
            ),
            'no',
          );
        await sendSimulatorFieldKey(target(pid), field, {
          x: key.x + key.width / 2,
          y: key.y + key.height / 2,
        });
        try {
          const deadline = performance.now() + 1200;
          do {
            const next = await keyboardOwner(input, false);
            if (next.pid !== pid) break;
            if (next.snapshot.keyboard?.kind === 'absent' && next.snapshot.keyboard.treeBound)
              return {
                kind: 'mechanism',
                wasVisible: true,
                visible: false,
                dismissed: true,
                mechanism: 'dismissKey',
              };
            await new Promise((resolve) => setTimeout(resolve, 50));
          } while (performance.now() < deadline && !signal.aborted);
          throw new AppError('COMMAND_FAILED', 'The keyboard did not confirm dismissal.', {
            reason: 'keyboard_dismiss_unconfirmed',
          });
        } catch (error) {
          throw discloseDispatchAfterSteps(error, 1);
        }
      },
      keyboardEnter: async (input) => {
        const { pid, snapshot } = await keyboardOwner(input, true);
        const field = focusedField(snapshot);
        if (!field) refuse('Return requires a unique focused field');
        await sendSimulatorFieldKey(target(pid), field);
        return { kind: 'visibility-echo' };
      },
      scrollDirection: async (input) => {
        pending = undefined;
        return scrollOnSimulator(
          input,
          signal,
          () => capture(input.target?.appBundleId, signal),
          (points, pid) => sendSimulatorContact({ ...target(pid), points, settledScroll: true }),
        );
      },
      fillPoint: async ({
        point,
        text,
        target: field,
        delayMs,
        appBundleId: app,
        execution,
        allowNonHittableCoordinateFallback,
      }) => {
        pending = undefined;
        const identifier = field?.identifier;
        if (
          !app ||
          !identifier ||
          delayMs !== 0 ||
          execution?.surface === 'springboard' ||
          allowNonHittableCoordinateFallback ||
          (field.bundleId && field.bundleId !== app) ||
          (field.type !== 'TextField' && field.type !== 'SecureTextField')
        ) {
          throw discloseDispatch(
            new AppError(
              'UNSUPPORTED_OPERATION',
              'Native fill needs an identified text field in the session app and zero delay.',
            ),
            'no',
          );
        }
        const fill = { identifier, secure: field.type === 'SecureTextField' };
        validateSimulatorText(text, fill);
        const { hit, matched } = await identifiedReceiver(app, point, identifier);
        if (matched.type !== field.type) refuse('field type changed');
        const needsFocus = matched.focused !== true;
        if (needsFocus) await press(point, hit, 50);
        try {
          await sendSimulatorText(target(hit.pid), text, fill);
        } catch (error) {
          throw discloseDispatchAfterSteps(error, needsFocus ? 1 : 0);
        }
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
        const candidate = pending;
        pending = undefined;
        if (input.probe !== 'touchReceiver') return { found: false };
        const app = input.options?.appBundleId;
        if (!app || !route?.nativeHitTest || input.execution?.surface === 'springboard')
          refuse('an app session is required');
        const readSignal = input.signal ? AbortSignal.any([signal, input.signal]) : signal;
        readSignal.throwIfAborted();
        const { point } = input;
        const prior =
          candidate?.app === app &&
          'snapshot' in candidate &&
          performance.now() - candidate.at < 100
            ? candidate.snapshot
            : undefined;
        const { hit, rect, ownerPid } = await receiver(app, point, readSignal, prior);
        const { identifier, label, type } = hit.node;
        pending = { point, app, hit, ownerPid };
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
          !('hit' in proof) ||
          proof.app !== appBundleId ||
          proof.point.x !== point.x ||
          proof.point.y !== point.y
        )
          refuse('no matching live receiver probe');
        if (
          options.button !== 'primary' ||
          options.count !== 1 ||
          !Number.isInteger(options.holdMs) ||
          options.holdMs < 0 ||
          options.holdMs > MAX_CONTACT_DURATION_MS ||
          options.doubleTap ||
          options.jitterPx ||
          options.intervalMs ||
          options.surface === 'springboard' ||
          execution?.surface === 'springboard'
        )
          refuse('only single primary taps are supported');
        if (proof.ownerPid !== proof.hit.pid && options.holdMs !== 0)
          refuse('web buttons support a single tap only');
        await press(point, proof.hit, options.holdMs || 20, proof.ownerPid);
      },
      longPressPoint: async ({
        point,
        durationMs = 800,
        appBundleId,
        execution,
        targetIdentifier,
      }) => {
        pending = undefined;
        if (
          !appBundleId ||
          !targetIdentifier?.trim() ||
          execution?.surface === 'springboard' ||
          !Number.isInteger(durationMs) ||
          durationMs <= 0 ||
          durationMs > MAX_CONTACT_DURATION_MS
        )
          refuse('a uniquely identified app target and a positive hold duration are required');
        const { hit } = await identifiedReceiver(appBundleId, point, targetIdentifier);
        await press(point, hit, durationMs);
      },
    },
  };
}
