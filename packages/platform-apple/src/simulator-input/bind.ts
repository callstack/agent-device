import {
  KEYBOARD_PRESS_NAMED_KEYS,
  type KeyboardPress,
} from '@agent-device/contracts/input-validation';
import { createFoldHelper } from '../foldable/fold-helper.ts';

import { SPRINGBOARD_BUNDLE_ID, type NATIVE_PHONE_INPUT } from '../simulator-native-only.ts';
import { nativeBack } from './back.ts';
import { nativeGestures } from './gestures.ts';
import { readSnapshotCompleteTree } from '@agent-device/contracts/snapshot-private-evidence';
import type {
  CaptureSnapshotInput,
  SnapshotResult,
} from '@agent-device/contracts/snapshot-runtime';
import { displayOwner, portraitOwner, inside } from './owner.ts';
import type { ElementTextTarget } from '@agent-device/contracts/element-text-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  type ReasonTable,
  AppError,
  KEYBOARD_DISMISS_REASONS,
  discloseDispatch,
  discloseDispatchAfterSteps,
} from '@agent-device/kernel/errors';
import type { Point, RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { simulatorAddressFor } from '../core/simctl.ts';
import {
  MAX_CONTACT_DURATION_MS,
  prepareSimulatorContact,
  prewarmSimulatorInput,
  sendSimulatorContact,
  sendSimulatorText,
  simulatorTextTiming,
  sendSimulatorFieldKey,
  requestSimulatorAlert,
  validateSimulatorText,
  type WebField,
} from './contact.ts';
import { scrollOnSimulator } from '../simulator-scroll.ts';
import {
  isSameElement,
  isSpringBoardTarget,
  matchingReceiver,
  type NativeAxHit,
} from '../native-ax/hit-test.ts';
import type { AppleSnapshotRoute } from '../snapshot-route.ts';
import {
  isFilesControl,
  isPickerControl,
  isShareControl,
  isShareDismiss,
  isShareDone,
} from '../snapshot-source/tree.ts';

const INPUT_REASONS = {
  // The simulator could not verify the press target.
  press: { reason: 'simulator_press_unproven' },
  // The share sheet did not show the expected destination after the press.
  share: { reason: 'share_sheet_navigation_unconfirmed' },
  // The keyboard was still visible or could not be measured after dismissal.
  dismiss: { reason: 'keyboard_dismiss_unconfirmed' },
  // The simulator could not confirm focus after the press.
  focus: { reason: 'simulator_focus_unconfirmed' },
  // The simulator could not verify the foreground app for input.
  owner: { reason: 'simulator_input_owner_unproven' },
} as const satisfies ReasonTable<'simulator input'>;

type ReceiverProof = Readonly<{
  app: string;
  point: Point;
  ownerPid: number;
  hit: NativeAxHit;
  sheetPid?: number;
}>;

function shareScenes(tree: readonly RawSnapshotNode[], ownerPid: number) {
  return tree.filter(
    (n) =>
      n.role === 'AXRemoteElement' &&
      n.pid !== ownerPid &&
      n.parentIndex !== undefined &&
      tree[n.parentIndex]?.role === '_UIScenePresentationView',
  );
}

function refuse(reason: string): never {
  throw discloseDispatch(
    new AppError('COMMAND_FAILED', 'Simulator input was not sent: ' + reason, {
      reason: INPUT_REASONS.press.reason,
    }),
    'no',
  );
}

function pressOwner(app: string | undefined, springboard: boolean) {
  if (springboard) return SPRINGBOARD_BUNDLE_ID;
  return app === SPRINGBOARD_BUNDLE_ID ? undefined : app;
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
      void prewarmSimulatorInput(simulatorAddressFor(readyDevice), runtimeLifetime).catch(() => {});
  }
  function target(expectedPid: number) {
    return { address: simulatorAddressFor(device), expectedPid, signal, runtimeLifetime };
  }
  async function capture(app: string | undefined, readSignal: AbortSignal, forPress = false) {
    await prepareSimulatorContact(readSignal);
    return route.captureForegroundOwner(
      device,
      { ...(forPress ? { forPress: true } : {}), options: { appBundleId: app } },
      readSignal,
    );
  }
  function sheetReceiver(
    proof: ReceiverProof,
    tree: readonly RawSnapshotNode[],
    sheet: RawSnapshotNode,
  ) {
    const {
      hit,
      ownerPid: pid,
      sheetPid,
      point: { x, y },
    } = proof;
    if (
      proof.app === SPRINGBOARD_BUNDLE_ID ||
      !sheetPid ||
      !sheet.rect ||
      !sheet.pid ||
      !hit.node.rect
    )
      refuse('no share sheet proof');
    const remote =
      hit.pid === sheet.pid &&
      (sheet.pid === sheetPid
        ? isShareControl(hit.node) || isPickerControl(hit.node)
        : isFilesControl(hit.node));
    const dismiss = hit.pid === pid && isShareDismiss(hit.node);
    if ((!remote && !dismiss) || inside(sheet.rect, x, y) !== remote)
      refuse('unverified share sheet action');
    // The service reports scene-local frames. Keep the original hit for the second probe.
    const local = hit.node.rect;
    const rect = remote
      ? { ...local, x: local.x + sheet.rect.x, y: local.y + sheet.rect.y }
      : local;
    const mapped = { ...hit.node, rect };
    const matches = tree.filter((n) => n.pid === hit.pid && isSameElement(n, mapped));
    const matched = matches[0];
    if (!matched || matches.length !== 1 || matched.hittable !== true || !inside(rect, x, y))
      refuse('share sheet receiver changed');
    return { rect, matched };
  }
  function namedReceiver(node: RawSnapshotNode) {
    return (
      (node.label?.trim() || node.identifier?.trim()) &&
      node.enabled !== false &&
      node.visibleToUser !== false
    );
  }
  function verifySystemHit(
    tree: readonly RawSnapshotNode[],
    matched: RawSnapshotNode,
    hit: NativeAxHit,
    pid: number,
    prior?: SnapshotResult,
  ) {
    if (!prior || hit.pid !== pid || !isSpringBoardTarget(tree, matched, pid))
      refuse('a visible Home icon or app switcher card is required');
  }
  function verifyHitSpace(
    hit: NativeAxHit,
    owner: NonNullable<ReturnType<typeof displayOwner>>,
    app: string,
    prior?: SnapshotResult,
  ) {
    const { width, height } = owner.viewport;
    if (hit.pid !== owner.pid && !prior) refuse('no named app receiver');
    if (!hit.landscape && width < height) return;
    if (
      app === SPRINGBOARD_BUNDLE_ID ||
      hit.landscape?.width !== width ||
      hit.landscape.height !== height
    )
      refuse('display orientation or owner changed');
  }
  async function receiver(
    app: string,
    { x, y }: Point,
    readSignal: AbortSignal,
    prior?: SnapshotResult,
  ) {
    const point = { x, y };
    const owner = displayOwner(prior ?? (await capture(app, readSignal)), app);
    if (!owner || !route.nativeHitTest) refuse('foreground owner is unknown');
    const { snapshot, pid, viewport } = owner;

    if (!inside({ x: 0, y: 0, ...viewport }, x, y)) refuse('point outside viewport');
    const hit = await route.nativeHitTest(device, pid, point, readSignal);
    if (!hit?.node.rect || !namedReceiver(hit.node)) refuse('no named app receiver');

    verifyHitSpace(hit, owner, app, prior);
    // Interactive presentation can hide duplicate receivers. Compare the complete acquisition.
    const tree = prior ? readSnapshotCompleteTree(snapshot) : snapshot.nodes;
    if (!tree) refuse('no receiver tree');
    const scenes = shareScenes(tree, pid);
    const sheet = scenes.at(-1);
    const sheetPid = scenes[0]?.pid;
    if (sheet) {
      if (!prior || hit.landscape) refuse('no share sheet proof');
      const proof: ReceiverProof = { app, point, hit, ownerPid: pid, sheetPid };
      const match = sheetReceiver(proof, tree, sheet);
      readSignal.throwIfAborted();
      return { proof, ...match, nodes: snapshot.nodes };
    }
    const { rect } = hit.node;
    if (!inside(rect, point.x, point.y)) refuse('point outside hit');
    const matched = matchingReceiver(tree, hit, pid);
    if (!matched) refuse('receiver is absent or ambiguous');
    if (app === SPRINGBOARD_BUNDLE_ID) verifySystemHit(tree, matched, hit, pid, prior);
    readSignal.throwIfAborted();

    return { proof: { app, point, hit, ownerPid: pid }, rect, nodes: snapshot.nodes, matched };
  }
  async function identifiedReceiver(
    app: string,
    point: Point,
    identifier: string,
    snapshot?: SnapshotResult,
  ) {
    const { proof, nodes, matched } = await receiver(app, point, signal, snapshot);
    if (
      'sheetPid' in proof ||
      matched.identifier !== identifier ||
      nodes?.filter((n) => n.identifier === identifier).length !== 1
    )
      refuse('target changed or is ambiguous');
    return { proof, matched };
  }
  async function press({ point, hit, ownerPid, sheetPid }: ReceiverProof, durationMs: number) {
    if (!route.nativeHitTest) refuse('receiver probe is unavailable');
    const { pid, node, landscape } = hit;
    const panel = landscape ? { x: landscape.x, y: landscape.y } : point;
    await sendSimulatorContact({
      // SharingUIService receives its own touches. WebKit delivers through the host app.
      ...(sheetPid && pid !== ownerPid ? { sharingPid: pid } : {}),
      ...target(ownerPid),
      rotation: landscape?.rotation,
      beforeDispatch: async () => {
        const current = await route.nativeHitTest?.(device, ownerPid, point, signal);
        if (
          !current ||
          current.pid !== pid ||
          !samePanelPoint(landscape, current.landscape) ||
          !isSameElement(node, current.node) ||
          current.node.enabled === false ||
          current.node.visibleToUser === false
        )
          refuse('receiver changed');
        signal.throwIfAborted();
      },
      points: [
        { ...panel, ms: 0 },
        { ...panel, ms: durationMs },
      ],
      settledScroll: false,
    });
  }
  type SheetTransition = 'tab' | 'open-files' | 'browse' | 'close-picker' | 'return-to-share';
  function sheetTransition({
    hit: { node, pid },
    sheetPid,
  }: ReceiverProof): SheetTransition | undefined {
    if (isPickerControl(node) && node.role === '_UITabButton') return 'tab';
    if (node.label === 'Save to Files') return 'open-files';
    if (isFilesControl(node)) {
      if (node.identifier === 'BackButton') return 'browse';
      if (pid === sheetPid) return 'close-picker';
      return 'return-to-share';
    }
    if (isShareDone(node)) return 'return-to-share';
  }
  function destinationProgress(
    proof: ReceiverProof,
    tree: readonly RawSnapshotNode[],
    top: number | undefined,
    transition: 'tab' | 'open-files' | 'browse',
  ) {
    const { node, pid } = proof.hit;
    if (transition === 'tab') {
      if (top !== pid) return 'changed';
      return tree.some(
        (n) =>
          n.pid === pid &&
          n.role === node.role &&
          n.label === node.label &&
          n.hittable &&
          n.selected,
      )
        ? 'confirmed'
        : 'pending';
    }

    const browsing = transition === 'browse';
    if (browsing && top !== pid) return 'changed';
    return top !== proof.sheetPid &&
      tree.some(
        (n) =>
          n.pid === top && n.hittable && isFilesControl(n) && (!browsing || n.label === 'Cancel'),
      )
      ? 'confirmed'
      : 'pending';
  }
  function sheetProgress(
    proof: ReceiverProof,
    tree: readonly RawSnapshotNode[],
    transition: SheetTransition,
  ) {
    const scenes = shareScenes(tree, proof.ownerPid);
    if (transition === 'close-picker' && !scenes.length) return 'confirmed';
    if (scenes[0]?.pid !== proof.sheetPid) return 'changed';
    const top = scenes.at(-1)?.pid;
    if (transition !== 'close-picker' && transition !== 'return-to-share')
      return destinationProgress(proof, tree, top, transition);
    if (transition === 'return-to-share' && scenes.length === 1) return 'confirmed';
    return 'pending';
  }
  async function readSheet(proof: ReceiverProof) {
    try {
      const snapshot = await capture(proof.app, signal, true);
      const tree = readSnapshotCompleteTree(snapshot);
      if (!tree || portraitOwner(snapshot, proof.app)?.pid !== proof.ownerPid) return null;
      return tree;
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        error.details?.snapshotRefusal !== 'remote-content-boundary'
      )
        throw error;
      return undefined;
    }
  }

  // UIKit keeps the old scene visible while an extension starts or tears down.
  // Retry only observations. The tap already reached the verified process.
  async function observeShareNavigation(proof: ReceiverProof) {
    const transition = sheetTransition(proof);
    if (!transition) return;
    const deadline = performance.now() + (transition === 'open-files' ? 6000 : 1500);
    try {
      do {
        signal.throwIfAborted();
        const tree = await readSheet(proof);
        if (tree === null) break;
        const state = tree && sheetProgress(proof, tree, transition);
        if (state === 'confirmed') return;
        if (state === 'changed') break;
        await new Promise((resolve) => setTimeout(resolve, 75));
      } while (performance.now() < deadline);
      throw new AppError(
        'OBSERVATION_UNAVAILABLE',
        'The tap was delivered but the next sheet or picker view could not be verified.',
        { reason: INPUT_REASONS.share.reason },
      );
    } catch (error) {
      throw discloseDispatchAfterSteps(error, 1);
    }
  }
  // The shared press guard compares the measured receiver with the requested target.
  // Bind its reading to one dispatch and recheck the receiver before contact.
  let pending: { app: string; snapshot: SnapshotResult; at: number } | ReceiverProof | undefined;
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
    const owner = displayOwner(snapshot, app);
    if (!owner) refuse('foreground display owner is unknown');
    return owner;
  }
  async function pressFieldKey(
    input: Parameters<PlatformRuntimeOperations['keyboardEnter']>[0],
    press?: KeyboardPress,
  ) {
    const key = press ? KEYBOARD_PRESS_NAMED_KEYS.find((name) => name === press.key) : 'return';
    if (!key || press?.modifiers.length)
      throw discloseDispatch(
        new AppError(
          'UNSUPPORTED_OPERATION',
          'Native simulator keyboard press requires a named key without modifiers.',
          {
            hint: 'Use type for text or press an unmodified named key in a focused field.',
          },
        ),
        'no',
      );
    const { pid, snapshot } = await keyboardOwner(input, true);
    const field = focusedField(snapshot, pid);
    if (!field) refuse('A keyboard press requires a unique focused field');
    await sendSimulatorFieldKey(target(pid), field, key);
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
  function editorPoint(node: RawSnapshotNode, tree: readonly RawSnapshotNode[]) {
    if (node.type !== 'TextView' || !node.rect) return;
    const glyph = tree.find(
      (n) =>
        n.parentIndex === node.index &&
        n.pid === node.pid &&
        n.role === node.role &&
        n.type === 'StaticText' &&
        n.rect &&
        n.rect.width > 0 &&
        n.rect.height > 0,
    )?.rect;
    if (!glyph) return;
    // A blank editor center can miss WebKit. Aim inside the first rendered line.
    const x = glyph.x + glyph.width / 2;
    const y = glyph.y + Math.min(10, glyph.height / 2);
    if (inside(node.rect, x, y)) return { x, y };
  }
  function webField(
    node: RawSnapshotNode,
    ownerPid: number,
    tree: readonly RawSnapshotNode[],
    viewport: SnapshotResult['viewport'],
  ): WebField {
    const { pid, label, rect } = node;
    if (
      !viewport ||
      !pid ||
      pid === ownerPid ||
      node.role !== 'WebAccessibilityObjectWrapper' ||
      (node.type !== 'TextField' && node.type !== 'SecureTextField' && node.type !== 'TextView') ||
      !label?.trim() ||
      !rect ||
      node.hittable !== true ||
      node.enabled === false ||
      node.visibleToUser === false
    )
      refuse('no visible web field');
    return {
      webPid: pid,
      label,
      secure: node.type === 'SecureTextField',
      ...(node.type === 'TextView' ? { multiline: true as const } : {}),
      point: {
        width: viewport.width,
        height: viewport.height,
        ...(editorPoint(node, tree) ?? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }),
      },
    };
  }
  function appField(identifier: string, type: string | undefined) {
    return {
      identifier,
      secure: type === 'SecureTextField',
      ...(type === 'TextView' ? { multiline: true as const } : {}),
    };
  }
  async function resolveWebFill(app: string, point: Point, field: ElementTextTarget, text: string) {
    const snapshot = await capture(app, signal, true);
    const tree = readSnapshotCompleteTree(snapshot);
    if (!tree) refuse('no complete web field tree');
    const editor =
      field.type === 'TextView'
        ? tree.find((n) => n.pid === field.pid && isSameElement(n, field))
        : undefined;
    const { proof, matched } = await receiver(
      app,
      (editor && editorPoint(editor, tree)) ?? point,
      signal,
      snapshot,
    );
    if (field.pid !== proof.hit.pid || !isSameElement(matched, field)) refuse('web field changed');
    const fill = webField(matched, proof.ownerPid, tree, snapshot.viewport);
    validateSimulatorText(text, fill);
    return { ownerPid: proof.ownerPid, tap: matched.focused ? undefined : proof, fill };
  }

  function verifyFocusedView(
    snapshot: SnapshotResult,
    pid: number,
    identifier: string,
    view: RawSnapshotNode,
    point: Point,
    field: ElementTextTarget,
  ) {
    // UIKit can return no hit inside a focused text view after Return.
    // No tap is needed. The sender checks the first responder before every edit.
    const focus = focusedField(snapshot, pid);
    if (
      !focus ||
      !('identifier' in focus) ||
      focus.identifier !== identifier ||
      !focus.multiline ||
      view.pid !== pid ||
      view.role !== 'UITextView' ||
      view.visibleToUser === false ||
      !view.rect ||
      !inside(view.rect, point.x, point.y) ||
      !isSameElement(view, field)
    )
      refuse('focused text view changed');
  }
  async function resolveFill(app: string, point: Point, field: ElementTextTarget, text: string) {
    if (field.role === 'WebAccessibilityObjectWrapper')
      return await resolveWebFill(app, point, field, text);
    if (!field.identifier) refuse('no field identifier');
    const fill = appField(field.identifier, field.type);
    validateSimulatorText(text, fill);
    const snapshot = fill.multiline ? await capture(app, signal, true) : undefined;
    if (snapshot) {
      const owner = displayOwner(snapshot, app);
      const tree = readSnapshotCompleteTree(snapshot);
      if (!owner || !tree || field.pid !== owner.pid) refuse('text view owner changed');
      const view = tree.find((n) => n.identifier === fill.identifier);
      if (view?.focused) {
        verifyFocusedView(snapshot, owner.pid, fill.identifier, view, point, field);
        return { ownerPid: owner.pid, fill };
      }
    }
    const { proof, matched } = await identifiedReceiver(app, point, fill.identifier, snapshot);
    if (matched.type !== field.type) refuse('field type changed');
    return { ownerPid: proof.ownerPid, tap: matched.focused ? undefined : proof, fill };
  }
  function verifyTapOptions(
    options: Parameters<NonNullable<PlatformRuntimeOperations['tapPoint']>>[0]['options'],
    surface: string | undefined,
  ) {
    if (
      options.button !== 'primary' ||
      options.count !== 1 ||
      !Number.isInteger(options.holdMs) ||
      options.holdMs < 0 ||
      options.holdMs > MAX_CONTACT_DURATION_MS ||
      options.doubleTap ||
      options.jitterPx ||
      options.intervalMs ||
      (options.surface !== undefined && options.surface !== surface)
    )
      refuse('only single primary taps are supported');
  }
  function appTextType(type: string | undefined) {
    return type === 'TextField' || type === 'SecureTextField' || type === 'TextView';
  }
  function focusedField(snapshot: SnapshotResult, pid: number) {
    const nodes = readSnapshotCompleteTree(snapshot) ?? snapshot.nodes;
    const fields = nodes?.filter(
      (n) =>
        n.focused &&
        (n.type === 'TextField' || n.type === 'SecureTextField' || n.type === 'TextView'),
    );
    const field = fields?.[0];
    if (fields?.length === 1 && field?.role === 'WebAccessibilityObjectWrapper')
      return webField(field, pid, nodes ?? [], snapshot.viewport);
    if (
      !field?.identifier?.trim() ||
      fields?.length !== 1 ||
      field.enabled === false ||
      nodes?.filter((n) => n.identifier === field.identifier).length !== 1
    )
      return;
    return appField(field.identifier, field.type);
  }
  async function alert(
    action: import('@agent-device/contracts/alert-contract').AlertAction,
    input: import('@agent-device/contracts/alert-runtime').AlertRuntimeInput,
  ) {
    pending = undefined;
    const { nativeAlert } = await import('./alerts.ts');
    return nativeAlert(action, input, signal, (app, choice) =>
      requestSimulatorAlert(
        { address: simulatorAddressFor(device), signal, runtimeLifetime },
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
      if (readSnapshotCompleteTree(snapshot) && displayOwner(snapshot, app))
        pending = { app, snapshot, at };
      const { foregroundOwnerApp: _owner, ...result } = snapshot;
      return result;
    },
    operations: {
      back: async ({ options, execution }) => {
        const app = options?.appBundleId;
        if (!app || execution?.surface === 'springboard' || app === SPRINGBOARD_BUNDLE_ID)
          refuse('back requires an app session');
        await nativeBack(
          app,
          signal,
          () => capture(app, signal, true),
          async (snapshot, button, point) => {
            const { proof, matched } = await receiver(app, point, signal, snapshot);
            if (matched !== button || proof.sheetPid) refuse('back button is covered');
            await press(proof, 20);
          },
        );
      },
      setOrientation: async ({ rotation }) => {
        pending = undefined;
        const { setAppleSimulatorOrientation } = await import('../foldable/orientation.ts');
        return setAppleSimulatorOrientation(device, rotation, { signal, allowSinglePanel: true });
      },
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
        (pid, points, viewport) =>
          sendSimulatorContact({ ...target(pid), points, viewport, settledScroll: false }),
      ),
      keyboardStatus: async (input) => ({
        kind: 'keyboard',
        visible: keyboardVisible((await keyboardOwner(input, false)).snapshot),
      }),
      keyboardDismiss: async (input) => {
        const { pid, snapshot, viewport } = await keyboardOwner(input, false);
        if (!keyboardVisible(snapshot))
          return { kind: 'mechanism', wasVisible: false, visible: false, dismissed: false };
        const field = focusedField(snapshot, pid);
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
          width: viewport.width,
          height: viewport.height,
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
            reason: INPUT_REASONS.dismiss.reason,
          });
        } catch (error) {
          throw discloseDispatchAfterSteps(error, 1);
        }
      },
      keyboardEnter: async (input) => {
        await pressFieldKey(input);
        return { kind: 'visibility-echo' };
      },
      keyboardPress: (input) => pressFieldKey(input, input),
      scrollDirection: async (input) => {
        pending = undefined;
        return scrollOnSimulator(
          input,
          signal,
          () => capture(input.target?.appBundleId, signal),
          (points, pid, viewport) =>
            sendSimulatorContact({ ...target(pid), points, viewport, settledScroll: true }),
        );
      },
      focusPoint: async ({ point, options, execution }) => {
        pending = undefined;
        const app = options?.appBundleId;
        if (!app || app === SPRINGBOARD_BUNDLE_ID || execution?.surface === 'springboard')
          refuse('focus requires an app session');
        const prior = await capture(app, signal, true);
        const { proof, matched } = await receiver(app, point, signal, prior);
        const tree = readSnapshotCompleteTree(prior);
        const { identifier, type } = matched;
        if (
          'sheetPid' in proof ||
          proof.hit.pid !== proof.ownerPid ||
          !identifier?.trim() ||
          !appTextType(type) ||
          tree?.filter((n) => n.identifier === identifier).length !== 1
        )
          refuse('focus requires one identified app field');
        await press(proof, 20);
        try {
          const after = await capture(app, signal, true);
          const field =
            displayOwner(after, app)?.pid === proof.ownerPid && focusedField(after, proof.ownerPid);
          if (
            !field ||
            !('identifier' in field) ||
            field.identifier !== identifier ||
            field.secure !== (type === 'SecureTextField') ||
            !!field.multiline !== (type === 'TextView')
          )
            throw new AppError(
              'OBSERVATION_UNAVAILABLE',
              'The tap was delivered but field focus could not be verified.',
              { reason: INPUT_REASONS.focus.reason },
            );
        } catch (error) {
          throw discloseDispatchAfterSteps(error, 1);
        }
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
        if (
          !app ||
          !field ||
          execution?.surface === 'springboard' ||
          allowNonHittableCoordinateFallback ||
          (field.bundleId && field.bundleId !== app) ||
          (field.type !== 'TextField' &&
            field.type !== 'SecureTextField' &&
            field.type !== 'TextView')
        ) {
          throw discloseDispatch(
            new AppError(
              'UNSUPPORTED_OPERATION',
              'Native fill needs an identified app field or a labelled WebKit field in the session app.',
            ),
            'no',
          );
        }
        const { ownerPid, tap, fill } = await resolveFill(app, point, field, text);
        const timing = simulatorTextTiming(text, delayMs, fill);
        if (tap) await press(tap, 50);
        try {
          await sendSimulatorText(target(ownerPid), text, { fill, timing });
        } catch (error) {
          throw discloseDispatchAfterSteps(error, tap ? 1 : 0);
        }
      },
      typeText: async ({ text, delayMs, options, execution }) => {
        pending = undefined;
        const app = options?.appBundleId;
        if (!app || execution?.surface === 'springboard') {
          throw discloseDispatch(
            new AppError('UNSUPPORTED_OPERATION', 'Native typing requires an app session.'),
            'no',
          );
        }
        const owner = displayOwner(await capture(app, signal), app);
        if (!owner)
          throw discloseDispatch(
            new AppError('COMMAND_FAILED', 'Native input requires a confirmed foreground app.', {
              reason: INPUT_REASONS.owner.reason,
            }),
            'no',
          );
        const { pid } = owner;
        const nodes = readSnapshotCompleteTree(owner.snapshot) ?? owner.snapshot.nodes;
        if (
          nodes?.some(
            (n) =>
              n.focused && (n.role === 'WebAccessibilityObjectWrapper' || n.type === 'TextView'),
          )
        ) {
          const field = focusedField(owner.snapshot, pid);
          if (!field || field.secure || (!('webPid' in field) && !field.multiline))
            refuse('typing requires one focused, non-secure editor');
          await sendSimulatorText(target(pid), text, {
            focus: field,
            timing: simulatorTextTiming(text, delayMs, field),
          });
        } else
          await sendSimulatorText(target(pid), text, {
            timing: simulatorTextTiming(text, delayMs),
          });
      },
      querySelector: async (input) => {
        const candidate = pending;
        pending = undefined;
        if (input.probe !== 'touchReceiver') return { found: false };
        const app = pressOwner(
          input.options?.appBundleId,
          input.execution?.surface === 'springboard',
        );
        if (!app || !route?.nativeHitTest) refuse('an app session is required');
        const readSignal = input.signal ? AbortSignal.any([signal, input.signal]) : signal;
        readSignal.throwIfAborted();
        const { point } = input;
        const prior =
          candidate?.app === app &&
          'snapshot' in candidate &&
          performance.now() - candidate.at < 100
            ? candidate.snapshot
            : undefined;
        const { proof, rect } = await receiver(app, point, readSignal, prior);
        const { identifier, label, type } = proof.hit.node;
        pending = proof;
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
          proof.app !== pressOwner(appBundleId, execution?.surface === 'springboard') ||
          proof.point.x !== point.x ||
          proof.point.y !== point.y
        )
          refuse('no matching live receiver probe');
        verifyTapOptions(options, execution?.surface);
        if (
          (proof.ownerPid !== proof.hit.pid ||
            proof.sheetPid ||
            proof.app === SPRINGBOARD_BUNDLE_ID) &&
          options.holdMs !== 0
        )
          refuse('web, share sheet and SpringBoard targets support a single tap only');
        await press(proof, options.holdMs || 20);
        if (proof.sheetPid && proof.hit.pid !== proof.ownerPid) await observeShareNavigation(proof);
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
        const { proof } = await identifiedReceiver(appBundleId, point, targetIdentifier);
        await press(proof, durationMs);
      },
    },
  };
}

function samePanelPoint(a: NativeAxHit['landscape'], b: NativeAxHit['landscape']) {
  if (!a || !b) return a === b;
  return (
    a.rotation === b.rotation &&
    a.width === b.width &&
    a.height === b.height &&
    a.x === b.x &&
    a.y === b.y
  );
}
