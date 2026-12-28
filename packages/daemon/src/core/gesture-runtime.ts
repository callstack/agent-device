import { gestureRefusalMessage } from '@agent-device/contracts/gesture-admission';
import type {
  GestureCommandInput,
  GesturePlan,
  GestureViewportScope,
} from '@agent-device/contracts/gesture-plan-types';
import type {
  GesturePlanInput,
  GestureRuntimeOperations,
} from '@agent-device/contracts/gesture-runtime';
import type {
  CaptureSnapshotInput,
  SnapshotResult,
} from '@agent-device/contracts/snapshot-runtime';
import {
  displayDensityRuntimeUse,
  gestureViewportRuntimeUse,
  resolveGestureRuntimePlan,
  type GestureRuntimePlan,
} from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import type { Rect } from '@agent-device/kernel/snapshot';
import type { DaemonCommandContext } from './context.ts';
import {
  admitRuntimeOperations,
  admitRuntimeUse,
  type RuntimeAdmissionBindings,
} from './runtime-admission.ts';
import { runtimeExecutionFromContext } from './snapshot-runtime-capture-input.ts';
import type {
  QuerySelectorRuntimeOperations,
  ReadTouchReceiverRuntimeOperations,
} from '@agent-device/contracts/selector-observation-runtime';
import type { DaemonFailureResponse } from '@agent-device/kernel/contracts';

/**
 * One request's bound gesture authority. `gesture` and `swipe` both build their plans inside the
 * shared client-side orchestration, which can execute several plans per request (`swipe --count`,
 * a drag's resolved endpoints), so the executor is a closure over the single binding rather than
 * a value frozen at bind time.
 */
export type BoundGestureExecutor = Readonly<{
  captureSnapshot: (input: CaptureSnapshotInput) => Promise<SnapshotResult>;
  performPlan: (
    plan: GesturePlan,
    context: DaemonCommandContext,
  ) => Promise<Record<string, unknown> | void>;
  /**
   * Present only when the admitted owner advertised its own frame read. Absence is not a failure:
   * the caller derives the frame from a capture instead, exactly as it does today for an owner
   * without one (Linux).
   */
  gestureViewport?: (context: DaemonCommandContext) => Promise<Rect>;
  /**
   * The owner's CONDITIONAL live selector read (#1542 off-screen rescue), present only when this
   * gesture tier's use admitted it; the gesture rows' endpoints resolve through the same
   * off-screen guard the touch rows do. Absence refuses on the capture's verdict unchanged.
   */
  querySelector?: QuerySelectorRuntimeOperations['querySelector'];
  readTouchReceiver?: ReadTouchReceiverRuntimeOperations['readTouchReceiver'];
}>;

export type ResolvedGestureRuntime =
  | Readonly<{ ok: false; response: DaemonFailureResponse }>
  | Readonly<{ ok: true; gestures: BoundGestureExecutor }>;

export type ResolvedGestureViewportRuntime =
  | Readonly<{ ok: false; response: DaemonFailureResponse }>
  | Readonly<{
      ok: true;
      read: (context: DaemonCommandContext) => Promise<Rect>;
    }>;

/** Admits and binds the internal Maestro viewport read at the gesture family's owner seam. */
export async function resolveBoundGestureViewportRuntime(
  params: { device: DeviceInfo } & RuntimeAdmissionBindings,
): Promise<ResolvedGestureViewportRuntime> {
  const admission = await admitRuntimeUse({
    command: 'runtime gesture-viewport',
    device: params.device,
    use: gestureViewportRuntimeUse,
    inspectFacts: params.inspectFacts,
    platformServices: params.platformServices,
    bindDevice: params.bindDevice,
  });
  if (admission.type === 'response') return { ok: false, response: admission.response };
  return { ok: true, read: selectGestureFrame(admission.runtime).gestureViewport };
}

/**
 * The admitted owner's own display density, read now through the gesture family's owner seam;
 * `undefined` when the owner declares no read or its read answers none. A refusal is not an error
 * here: the caller asked for a unit, not for this read.
 */
export async function readBoundDisplayDensity(
  params: { device: DeviceInfo } & RuntimeAdmissionBindings,
): Promise<number | undefined> {
  const admission = await admitRuntimeUse({
    command: 'runtime display-density',
    device: params.device,
    use: displayDensityRuntimeUse,
    inspectFacts: params.inspectFacts,
    platformServices: params.platformServices,
    bindDevice: params.bindDevice,
  });
  if (admission.type === 'response') return undefined;
  return await admission.runtime.operations.readDisplayDensity({});
}

/**
 * The one place `gesture` and `swipe` reach a device (ADR 0019). The gesture input selects ONE
 * execution tier, admission inspects that tier's fact on the exact owner, and the handler binds
 * once — before any plan is built, so a device that cannot synthesize this gesture is refused
 * where the retired `requireGestureSupported` refused it rather than mid-series.
 *
 * The refusal message is composed from the tier and the device so every string the retired
 * admission produced survives verbatim; the hint comes from the owner's own fact.
 */
export async function resolveBoundGestureRuntime(
  params: {
    device: DeviceInfo;
    /** The normalized gesture — for `swipe`, the fling its motion normalizes to. */
    input: GestureCommandInput;
  } & RuntimeAdmissionBindings,
): Promise<ResolvedGestureRuntime> {
  const plan = resolveGestureRuntimePlan(params.input);
  const admitted = await admitRuntimeOperations({
    command: 'gesture',
    device: params.device,
    required: plan.use.required,
    inspectFacts: params.inspectFacts,
    platformServices: params.platformServices,
    bindDevice: params.bindDevice,
    // The retired admission THREW an `AppError`, which the gesture handler's catch normalized —
    // so the refusal is built the same way here. Going through `errorResponse` instead would
    // drop the code's default hint and its `retriable` classification from the wire shape.
    unavailableResponse: (unavailable) => ({
      ok: false,
      error: normalizeError(
        new AppError(
          'UNSUPPORTED_OPERATION',
          gestureRefusalMessage(params.device, plan.tier, params.input.intent),
          {
            gesture: params.input.intent,
            ...(unavailable.hint === undefined ? {} : { hint: unavailable.hint }),
          },
        ),
      ),
    }),
  });
  if (admitted.type === 'response') return { ok: false, response: admitted.response };
  // One bind, with the exactly-typed use the tier selected (ADR 0019 §9).
  return {
    ok: true,
    gestures: await bindGestureTier(
      admitted.bind,
      params.device,
      plan,
      gestureViewportScope(params.input),
    ),
  };
}

function gestureViewportScope(input: GestureCommandInput): GestureViewportScope | undefined {
  if (input.intent === 'fling' && 'preset' in input && input.preset === 'split-view-exit') {
    return 'display';
  }
  if (input.intent === 'path') return 'including-keyboard';
  if (
    input.intent === 'pan' &&
    (input.pointerCount ?? 1) === 1 &&
    input.executionProfile !== 'endpoint-hold'
  ) {
    return 'including-keyboard';
  }
  return undefined;
}

/**
 * The ONE place each bound gesture tier executes (R52/R54, shared by `gesture` and `swipe`).
 *
 * Each branch binds its own exactly-typed use, so the operation it calls is non-optional by
 * construction — no cast, no non-null repair, and exactly one lexical owner per tier, which is
 * what lets the cutover gate prove no parallel route exists. The branches read alike because
 * the tiers share their mechanics; what differs is the cell each one proves.
 */
async function bindGestureTier(
  bind: Extract<Awaited<ReturnType<typeof admitRuntimeOperations>>, { type: 'admitted' }>['bind'],
  device: DeviceInfo,
  plan: GestureRuntimePlan,
  scope?: GestureViewportScope,
): Promise<BoundGestureExecutor> {
  switch (plan.tier) {
    case 'plan': {
      const runtime = await bind(device, plan.use);
      return {
        performPlan: async (gesturePlan, context) =>
          await runtime.operations.performGesturePlan(gesturePlanInput(gesturePlan, context)),
        ...selectGestureFrame(runtime, scope),
        ...(runtime.operations.querySelector
          ? { querySelector: runtime.operations.querySelector }
          : {}),
        ...(runtime.operations.readTouchReceiver
          ? { readTouchReceiver: runtime.operations.readTouchReceiver }
          : {}),
      };
    }
    case 'directional-fling': {
      const runtime = await bind(device, plan.use);
      return {
        performPlan: async (gesturePlan, context) =>
          await runtime.operations.performDirectionalFlingPlan(
            gesturePlanInput(gesturePlan, context),
          ),
        ...selectGestureFrame(runtime),
        ...(runtime.operations.querySelector
          ? { querySelector: runtime.operations.querySelector }
          : {}),
        ...(runtime.operations.readTouchReceiver
          ? { readTouchReceiver: runtime.operations.readTouchReceiver }
          : {}),
      };
    }
    case 'multi-touch': {
      const runtime = await bind(device, plan.use);
      return {
        performPlan: async (gesturePlan, context) =>
          await runtime.operations.performMultiTouchGesturePlan(
            gesturePlanInput(gesturePlan, context),
          ),
        ...selectGestureFrame(runtime),
        ...(runtime.operations.querySelector
          ? { querySelector: runtime.operations.querySelector }
          : {}),
        ...(runtime.operations.readTouchReceiver
          ? { readTouchReceiver: runtime.operations.readTouchReceiver }
          : {}),
      };
    }
    case 'target-authored-drag': {
      const runtime = await bind(device, plan.use);
      return {
        performPlan: async (gesturePlan, context) =>
          await runtime.operations.performTargetAuthoredDrag(
            gesturePlanInput(gesturePlan, context),
          ),
        // A held pan reaches this tier too, and a pan's frame read includes the keyboard.
        ...selectGestureFrame(runtime, scope),
        ...(runtime.operations.querySelector
          ? { querySelector: runtime.operations.querySelector }
          : {}),
        ...(runtime.operations.readTouchReceiver
          ? { readTouchReceiver: runtime.operations.readTouchReceiver }
          : {}),
      };
    }
  }
}

/** Keeps both viewport paths inside the request's admitted gesture binding. */
function selectGestureFrame(
  runtime: Readonly<{
    operations: Readonly<{
      gestureViewport: GestureRuntimeOperations['gestureViewport'];
    }>;
  }>,
): Required<Pick<BoundGestureExecutor, 'gestureViewport'>>;
function selectGestureFrame(
  runtime: Readonly<{
    operations: Readonly<{
      captureSnapshot: (input: CaptureSnapshotInput) => Promise<SnapshotResult>;
      gestureViewport?: GestureRuntimeOperations['gestureViewport'];
    }>;
  }>,
  scope?: GestureViewportScope,
): Pick<BoundGestureExecutor, 'captureSnapshot' | 'gestureViewport'>;
function selectGestureFrame(
  runtime: Readonly<{
    operations: Readonly<{
      captureSnapshot?: (input: CaptureSnapshotInput) => Promise<SnapshotResult>;
      gestureViewport?: GestureRuntimeOperations['gestureViewport'];
    }>;
  }>,
  scope?: GestureViewportScope,
): Partial<Pick<BoundGestureExecutor, 'captureSnapshot' | 'gestureViewport'>> {
  const { gestureViewport } = runtime.operations;
  const selectedCapture = runtime.operations.captureSnapshot
    ? { operations: { captureSnapshot: runtime.operations.captureSnapshot } }
    : undefined;
  const selected = gestureViewport ? { operations: { gestureViewport } } : undefined;
  return Object.freeze({
    ...(selectedCapture
      ? {
          captureSnapshot: async (input: CaptureSnapshotInput) =>
            await selectedCapture.operations.captureSnapshot(input),
        }
      : {}),
    ...(selected
      ? {
          gestureViewport: async (context: DaemonCommandContext) =>
            await selected.operations.gestureViewport(gestureViewportInput(context, scope)),
        }
      : {}),
  });
}

/** The neutral intent one gesture carries, projected from a resolved command context. */
function gesturePlanInput(plan: GesturePlan, context: DaemonCommandContext): GesturePlanInput {
  return {
    plan,
    ...(context.appBundleId === undefined ? {} : { options: { appBundleId: context.appBundleId } }),
    execution: runtimeExecutionFromContext(context),
  };
}

function gestureViewportInput(context: DaemonCommandContext, scope?: GestureViewportScope) {
  return {
    ...(scope ? { scope } : {}),
    ...(context.appBundleId === undefined ? {} : { options: { appBundleId: context.appBundleId } }),
    execution: runtimeExecutionFromContext(context),
  };
}
