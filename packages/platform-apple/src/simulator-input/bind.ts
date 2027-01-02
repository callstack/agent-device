import { nativeBack } from './back.ts';
import { bindNativeText, type NativeTextOperations } from './text.ts';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import { classifyTouchReceiverReading } from '../touch-receiver-reading.ts';
import { scrollOnSimulator } from '../simulator-scroll.ts';
import { bindNativeGestures } from './gestures.ts';
import { areCapturedRectsAtSamePosition } from '@agent-device/kernel/rect-center';
import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { RawSnapshotNode, Point } from '@agent-device/kernel/snapshot';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { AppleSnapshotRoute } from '../snapshot-route.ts';
import type { NativeAxHit } from '../snapshot-source/hit-test.ts';
import { simulatorAddressFor } from '../core/simctl.ts';
import { displayOwner, inside, refuse } from './owner.ts';
import {
  sendSimulatorEdit,
  requestSimulatorAlert,
  prewarmSimulatorInput,
  sendSimulatorContact,
  MAX_CONTACT_DURATION_MS,
} from './contact.ts';

// Match the sender's foreground read limit. Preparation and app launch are outside this window.
const FINAL_HIT_LIMIT_MS = 100;

/** A value can change between the two reads, so it is not part of the identity. */
function isSameElement(
  left: RawSnapshotNode,
  right: Pick<RawSnapshotNode, 'type' | 'role' | 'label' | 'identifier' | 'rect'>,
): boolean {
  return (
    left.type === right.type &&
    left.role === right.role &&
    left.identifier === right.identifier &&
    left.label === right.label &&
    areCapturedRectsAtSamePosition(left.rect, right.rect)
  );
}

function isToggle(node: RawSnapshotNode) {
  return node.type === 'Switch' && node.role === 'SwiftUI.AccessibilityNode';
}

function cellProxy(node: RawSnapshotNode) {
  // UIKit can expose the same cell through a proxy in the tree and a concrete cell at the point.
  return node.role === 'UITableViewCell' && node.identifier?.trim() && node.label?.trim()
    ? { ...node, role: 'UITableViewCellAccessibilityElement', type: 'Cell' }
    : undefined;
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

type Proof = Readonly<{
  app: string;
  pid: number;
  generation: string;
  point: Point;
  hit: NativeAxHit;
  matched: RawSnapshotNode;
}>;

function requirePrimaryTap({
  execution,
  options,
}: Parameters<PlatformRuntimeOperations['tapPoint']>[0]) {
  if (
    execution?.surface === 'springboard' ||
    options.surface === 'springboard' ||
    options.tapOrigin === 'ref-plan' ||
    options.button !== 'primary' ||
    options.count !== 1 ||
    options.doubleTap ||
    options.jitterPx ||
    !Number.isInteger(options.holdMs) ||
    options.holdMs < 0 ||
    options.holdMs > MAX_CONTACT_DURATION_MS
  )
    refuse('use one primary app tap without jitter');
}

export function bindNativeInput(
  device: DeviceInfo,
  signal: AbortSignal,
  route: Pick<AppleSnapshotRoute, 'captureForegroundOwner' | 'hitTest' | 'prepareNativeReader'>,
  runtimeLifetime: AbortSignal,
): Pick<
  PlatformRuntimeOperations,
  'readTouchReceiver' | 'tapPoint' | 'scrollDirection' | 'gestureViewport' | 'performGesturePlan'
> & {
  text: NativeTextOperations;
  system: Pick<
    PlatformRuntimeOperations,
    'back' | 'readAlert' | 'awaitAlert' | 'acceptAlert' | 'dismissAlert'
  >;
  prewarmInput(device: DeviceInfo): void;
} {
  const simulator = simulatorAddressFor(device);
  let pending: Proof | undefined;
  const capture = (appBundleId: string, readSignal = signal) =>
    route.captureForegroundOwner(device, { options: { appBundleId, raw: true } }, readSignal);

  async function liveHit(pid: number, generation: string, point: Point, readSignal: AbortSignal) {
    readSignal.throwIfAborted();
    const hit = await route.hitTest?.({ simulator, pid, generation, point, signal: readSignal });
    readSignal.throwIfAborted();
    if (
      !hit ||
      !hit.node.rect ||
      !inside(hit.node.rect, point.x, point.y) ||
      hit.node.enabled === false ||
      hit.node.visibleToUser === false ||
      !(hit.node.label?.trim() || hit.node.identifier?.trim())
    )
      refuse('no named app receiver');
    if (
      !hit.touchMatch ||
      (hit.touchMatch === 'innerSwitch' && (!isToggle(hit.node) || !hit.node.identifier?.trim()))
    )
      refuse('unable to match the touch receiver to the named element');
    return hit;
  }

  async function receiver(
    app: string,
    point: Point,
    readSignal: AbortSignal,
    prior?: SnapshotResult,
  ): Promise<Proof> {
    void prewarmSimulatorInput(simulator, runtimeLifetime).catch(() => {});
    const snapshot = prior ?? (await capture(app, readSignal));
    const owner = displayOwner(snapshot, app);
    const generation = snapshot.comparisonIdentity?.lineage.generation;
    if (!owner || !generation || !snapshot.nodes) refuse('no complete app capture');
    const { pid, viewport } = owner;
    if (!inside(viewport, point.x, point.y)) refuse('point outside viewport');
    const hit = await liveHit(pid, generation, point, readSignal);
    if (
      hit.landscape
        ? hit.landscape.width !== viewport.width || hit.landscape.height !== viewport.height
        : viewport.width >= viewport.height
    )
      refuse('display orientation changed');
    const proxy = cellProxy(hit.node);
    const matches = snapshot.nodes.filter(
      (n) => isSameElement(n, hit.node) || (proxy && isSameElement(n, proxy)),
    );
    const [match, duplicate] = matches;
    if (
      !match ||
      duplicate ||
      match.pid !== pid ||
      match.enabled === false ||
      match.visibleToUser === false ||
      match.hittable !== true
    )
      refuse('receiver is absent, covered or ambiguous');
    return { app, pid, generation, point: { x: point.x, y: point.y }, hit, matched: match };
  }

  async function prove(
    app: string | undefined,
    point: Point,
    readSignal: AbortSignal,
    prior?: SnapshotResult,
  ) {
    if (!app || app === 'com.apple.springboard') refuse('an app session is required');
    try {
      return await receiver(app, point, readSignal, prior);
    } catch (error) {
      if (error instanceof AppError && typeof error.details?.proofFailure === 'string')
        refuse('unable to verify the foreground app', error.details.proofFailure);
      if (error instanceof AppError) throw discloseDispatch(error, 'no');
      readSignal.throwIfAborted();
      refuse('unable to verify the app receiver');
    }
  }

  async function recheckReceiver(proof: Proof, checkSignal: AbortSignal) {
    const {
      pid,
      hit: { node, landscape },
    } = proof;
    const started = performance.now();
    let current: NativeAxHit;
    try {
      current = await liveHit(pid, proof.generation, proof.point, checkSignal);
    } catch (error) {
      if (error instanceof AppError) throw discloseDispatch(error, 'no');
      signal.throwIfAborted();
      refuse('unable to recheck the receiver');
    }
    if (performance.now() - started > FINAL_HIT_LIMIT_MS)
      refuse('the final receiver read took too long');
    if (
      current.touchMatch !== proof.hit.touchMatch ||
      !samePanelPoint(landscape, current.landscape) ||
      !isSameElement(node, current.node)
    )
      refuse('receiver changed before dispatch');
  }

  async function dispatchPress(proof: Proof, ms: number) {
    const { landscape } = proof.hit;
    const { x, y } = landscape ?? proof.point;
    await sendSimulatorContact({
      address: simulator,
      expectedPid: proof.pid,
      signal,
      runtimeLifetime,
      points: [
        { ms: 0, x, y },
        { ms, x, y },
      ],
      rotation: landscape?.rotation,
      beforeDispatch: (checkSignal) => recheckReceiver(proof, checkSignal),
    });
  }

  async function alert(
    action: import('@agent-device/contracts/alert-contract').AlertAction,
    input: import('@agent-device/contracts/alert-runtime').AlertRuntimeInput,
  ) {
    pending = undefined;
    const { nativeAlert } = await import('./alerts.ts');
    return nativeAlert(action, input, signal, (app, choice) =>
      requestSimulatorAlert({ address: simulator, signal, runtimeLifetime }, app, choice),
    );
  }
  return {
    system: {
      back: async ({ options, execution }) => {
        pending = undefined;
        const app = options?.appBundleId;
        if (!app || execution?.surface === 'springboard' || app === 'com.apple.springboard')
          refuse('back requires an app session');
        await nativeBack(
          app,
          signal,
          () => capture(app),
          async (snapshot, button, point) => {
            const proof = await prove(app, point, signal, snapshot);
            if (proof.matched !== button) refuse('back button is covered');
            await dispatchPress(proof, 20);
          },
        );
      },
      readAlert: (input) => alert('get', input),
      awaitAlert: (input) => alert('wait', input),
      acceptAlert: (input) => alert('accept', input),
      dismissAlert: (input) => alert('dismiss', input),
    },
    text: bindNativeText({
      signal,
      capture: (app, readSignal) => {
        pending = undefined;
        return capture(app, readSignal);
      },
      receiver: async (app, point, snapshot) => {
        const proof = await prove(app, point, signal, snapshot);
        return { node: proof.matched, press: (ms) => dispatchPress(proof, ms) };
      },
      send: (expectedPid, plan, field, generation) =>
        sendSimulatorEdit(
          {
            address: simulator,
            signal,
            runtimeLifetime,
            expectedPid,
            beforeDispatch: async (checkSignal) => {
              const rect = field.rect;
              if (!rect) refuse('missing field bounds');
              const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
              const hit = await liveHit(expectedPid, generation, point, checkSignal);
              if (
                (hit.node.pid !== undefined && hit.node.pid !== expectedPid) ||
                hit.touchMatch !== 'element' ||
                !isSameElement(field, hit.node)
              )
                refuse('the focused field changed before editing');
            },
          },
          plan,
        ),
    }),
    prewarmInput: (readyDevice) => {
      void route.prepareNativeReader?.(readyDevice, runtimeLifetime).catch(() => {});
      void prewarmSimulatorInput(simulatorAddressFor(readyDevice), runtimeLifetime).catch(() => {});
    },
    scrollDirection: (input) => {
      pending = undefined;
      return scrollOnSimulator(input, { address: simulator, signal, runtimeLifetime }, capture);
    },
    ...bindNativeGestures({ address: simulator, signal, runtimeLifetime }, capture),
    readTouchReceiver: async (input) => {
      pending = undefined;
      if (input.execution?.surface === 'springboard') refuse('an app session is required');
      const readSignal = input.signal ? AbortSignal.any([signal, input.signal]) : signal;
      const proof = await prove(input.options?.appBundleId, input.target.point, readSignal);
      const { identifier, label, type, rect } = proof.hit.node;
      if (!rect) refuse('receiver has no frame');
      pending = proof;
      const verdict = classifyTouchReceiverReading(
        { kind: 'measured', chain: [{ identifier, label, type, rect }] },
        input.target.node,
        input.target.parent,
      );
      return verdict.kind === 'other' && proof.hit.touchMatch === 'innerSwitch'
        ? { ...verdict, innerSwitchVerified: true }
        : verdict;
    },
    tapPoint: async (input) => {
      const { appBundleId, point, options } = input;
      const prior = pending;
      pending = undefined;
      requirePrimaryTap(input);
      const proof =
        options.tapOrigin === 'coordinate' ? await prove(appBundleId, point, signal) : prior;
      if (
        !proof ||
        proof.app !== appBundleId ||
        proof.point.x !== point.x ||
        proof.point.y !== point.y
      )
        refuse('no verified receiver for this tap');
      const {
        hit: { node },
      } = proof;
      // The Toggle label can prove the owner for a probe. A touch there need not flip the switch.
      if (isToggle(node) && proof.hit.touchMatch !== 'innerSwitch')
        refuse('the enclosing Toggle does not establish a switch contact point');
      // A Switch can receive both phases of a 20 ms tap without changing value on iOS 27.
      const ms = options.holdMs || (node.type === 'Switch' ? 50 : 20);
      await dispatchPress(proof, ms);
    },
  };
}
