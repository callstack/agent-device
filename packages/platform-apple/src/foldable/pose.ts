import {
  type SetFoldPoseInput,
  foldPoseForHingeAngle,
  FOLD_SCREEN_COORDINATE_SPACE,
  type FoldPose,
} from '@agent-device/contracts/device';
import {
  FOLD_REASONS,
  type FoldScreenReport,
  type SetFoldPoseResult,
} from '@agent-device/contracts/fold-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { Deadline, pollUntilSettled } from '@agent-device/host-kit/retry';

import {
  IOS_FOLD_PANEL_LAST_READ_MS,
  IOS_FOLD_PANEL_READ_INTERVAL_MS,
  IOS_FOLD_PANEL_SETTLE_TIMEOUT_MS,
  IOS_FOLD_POSE_READ_INTERVAL_MS,
  IOS_FOLD_POSE_SETTLE_ATTEMPTS,
  IOS_FOLD_POSE_STABLE_DEGREES,
} from '../core/config.ts';
import {
  queryAppleDisplayInventory,
  type AppleDeviceDisplay,
  type AppleDisplayInventory,
} from '../core/display-inventory.ts';
import { requireSimulatorDevice } from '../core/simulator.ts';
import { FOLD_HELPER_REASONS, createFoldHelper, type FoldHelper } from './fold-helper.ts';

const APPLE_FOLD_POSE_REASONS = {
  // The iOS simulator received the pose, but the first hinge read returned no sample to verify it.
  dispatchedUnverified: { reason: 'fold-pose-dispatched-unverified' },
  // The iOS simulator hinge did not reach the angle of the final keyframe.
  angleUnverified: { reason: 'fold-angle-unverified' },
  // The iOS simulator hinge reached the pose but never came to rest.
  unsettled: { reason: 'fold-pose-unsettled' },
} as const satisfies ReasonTable<'fold'>;

const FOLDABLE_REQUIRED_HINT =
  'fold sets the hinge angle of a foldable simulator such as iPhone Duo; this simulator reports one integrated panel, so it has no hinge to pose.';

const INVENTORY_REQUIRED_HINT =
  "fold needs the simulator's integrated displays to identify a foldable: the default set uses CoreDevice and a scoped set uses the fold helper. The apple_display_inventory_unresolved diagnostic names why the read failed.";

const DISPATCHED_UNVERIFIED_HINT =
  'The pose request was sent and the device may have followed it, but the first hinge-angle read returned no sample, so fold cannot confirm it. Take a screenshot or snapshot to see which panel is lit; hingeReadFailure names why the read failed.';

const POSE_UNSETTLED_HINT =
  'The hinge reached the requested pose and was still moving when the read budget ended. Retry the fold to see whether the simulator holds the pose.';

/** Sets a simulator hinge through guest HID and verifies the pose with separate guest hinge reads. */
export async function setAppleFoldPose(
  device: DeviceInfo,
  input: SetFoldPoseInput,
  options: { signal?: AbortSignal } = {},
): Promise<SetFoldPoseResult> {
  options.signal?.throwIfAborted();
  requireSimulatorDevice(device, 'fold');
  const intent = input;
  const targetAngle = intent.keyframes?.at(-1)?.angle;
  const pose = intent.pose ?? foldPoseForHingeAngle(targetAngle!)!;
  // One helper serves the panel reads, the dispatch, and every hinge read.
  const helper = createFoldHelper(device);
  const inventory = await queryAppleDisplayInventory(device, {
    signal: options.signal,
    foldHelper: helper,
  });
  requireFoldableInventory(device, inventory);

  await helper.setPose(intent.keyframes ?? pose, options.signal);
  emitDiagnostic({
    level: 'info',
    phase: 'apple_fold_pose_dispatched',
    data: { deviceId: device.id, pose },
  });

  const hingeAngleDegrees = await awaitHingePose(device, helper, pose, options.signal, targetAngle);
  // Panels were measured only at the named poses, so a custom final angle keeps one panel read.
  const litPanel = intent.pose
    ? await awaitPoseLitPanel(device, helper, intent.pose, options.signal)
    : litPanelOf(await readGuestPanelTable(device, helper, options.signal));
  return {
    pose: foldPoseForHingeAngle(hingeAngleDegrees)!,
    hingeAngleDegrees,
    ...(litPanel ? { screen: screenReport(litPanel) } : {}),
  };
}

function isHingeNoSample(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.reason === FOLD_HELPER_REASONS.hingeAngleNoSample.reason
  );
}

/**
 * The toolchain cannot read the hinge, so the pose is neither confirmed nor refuted. The HID
 * command was delivered, though, so the device may already be in the requested pose; the lit
 * panel is evidence for the caller to weigh, not a verification (panel power cannot separate
 * `half-open` from `open`).
 */
async function dispatchedUnverifiedPoseError(
  device: DeviceInfo,
  helper: FoldHelper,
  pose: FoldPose,
  signal: AbortSignal | undefined,
  targetAngle: number | undefined,
  cause: unknown,
): Promise<AppError> {
  const litPanel = litPanelOf(await readGuestPanelTable(device, helper, signal));
  return new AppError(
    'COMMAND_FAILED',
    `${device.name} received the ${pose} pose request, but the first hinge-angle read returned no sample to verify it`,
    {
      deviceId: device.id,
      requestedPose: pose,
      ...(targetAngle === undefined ? {} : { targetAngleDegrees: targetAngle }),
      reason: APPLE_FOLD_POSE_REASONS.dispatchedUnverified.reason,
      ...(litPanel ? { screen: screenReport(litPanel) } : {}),
      ...(cause instanceof AppError ? { hingeReadFailure: cause.details } : {}),
      hint: DISPATCHED_UNVERIFIED_HINT,
    },
    cause,
  );
}

function requireFoldableInventory(device: DeviceInfo, inventory: AppleDisplayInventory): void {
  if (inventory.unresolved) {
    throw new AppError('COMMAND_FAILED', 'The simulator reported no panel table', {
      deviceId: device.id,
      hint: INVENTORY_REQUIRED_HINT,
    });
  }
  if (!inventory.multiScreen) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      `${device.name} is not a foldable simulator: fold requires more than one integrated panel`,
      {
        deviceId: device.id,
        reason: FOLD_REASONS.singlePanelDevice.reason,
        hint: FOLDABLE_REQUIRED_HINT,
      },
    );
  }
}

/**
 * Reads the hinge until it reports the requested pose. Each read is a fresh guest CoreMotion
 * subscription; every read after the first reports its latest sample after a fixed window, so two
 * reads are spaced apart and the attempt count bounds the settle budget. HID delivery alone cannot
 * prove the runtime accepted the requested hinge state.
 *
 * `closed` and `open` are the hinge's two end stops, so one read at the stop is the pose. A
 * `half-open` angle proves only the category, because a hinge travelling between the stops passes
 * through it, so that pose is the hinge *resting* inside the interval and two consecutive reads
 * have to show it (ADR 0025).
 */
async function awaitHingePose(
  device: DeviceInfo,
  helper: FoldHelper,
  pose: FoldPose,
  signal: AbortSignal | undefined,
  targetAngle?: number,
): Promise<number> {
  let observed: number | undefined;
  let previous: number | undefined;
  for (let attempt = 1; attempt <= IOS_FOLD_POSE_SETTLE_ATTEMPTS; attempt += 1) {
    signal?.throwIfAborted();
    previous = observed;
    try {
      observed = await helper.readHingeAngle({
        signal,
        windowMs: attempt > 1 ? IOS_FOLD_POSE_READ_INTERVAL_MS : 0,
      });
    } catch (error) {
      if (observed !== undefined || !isHingeNoSample(error)) throw error;
      throw await dispatchedUnverifiedPoseError(device, helper, pose, signal, targetAngle, error);
    }
    if (isVerifiedHingePose(observed, previous, pose, targetAngle)) return observed;
  }
  throw hingeVerificationError(device, pose, observed, previous, targetAngle);
}

function isVerifiedHingePose(
  observed: number,
  previous: number | undefined,
  pose: FoldPose,
  targetAngle: number | undefined,
): boolean {
  if (targetAngle !== undefined) return isSettledTargetAngle(observed, previous, targetAngle);
  if (foldPoseForHingeAngle(observed) !== pose) return false;
  return (
    pose !== 'half-open' || (previous !== undefined && isSettledHalfOpenPair(observed, previous))
  );
}

function isSettledTargetAngle(
  observed: number,
  previous: number | undefined,
  targetAngle: number,
): boolean {
  if (!matchesTargetAngle(observed, targetAngle)) return false;
  if (targetAngle === 0 || targetAngle === 180) return true;
  return (
    previous !== undefined &&
    matchesTargetAngle(previous, targetAngle) &&
    Math.abs(observed - previous) <= IOS_FOLD_POSE_STABLE_DEGREES
  );
}

function matchesTargetAngle(
  observed: number | undefined,
  targetAngle: number | undefined,
): boolean {
  return (
    targetAngle === undefined ||
    (observed !== undefined && Math.abs(observed - targetAngle) <= IOS_FOLD_POSE_STABLE_DEGREES)
  );
}

function hingeVerificationError(
  device: DeviceInfo,
  pose: FoldPose,
  observed: number | undefined,
  previous: number | undefined,
  targetAngle: number | undefined,
): AppError {
  if (!matchesTargetAngle(observed, targetAngle)) {
    return new AppError('COMMAND_FAILED', 'The hinge did not reach the final keyframe angle', {
      reason: APPLE_FOLD_POSE_REASONS.angleUnverified.reason,
      targetAngleDegrees: targetAngle,
      hingeAngleDegrees: observed,
      deviceId: device.id,
    });
  }
  if (targetAngle !== undefined && observed !== undefined)
    return unsettledPoseError(device, foldPoseForHingeAngle(observed)!, observed, previous);
  if (observed !== undefined && pose === 'half-open' && foldPoseForHingeAngle(observed) === pose) {
    return unsettledPoseError(device, pose, observed, previous);
  }
  return unverifiedPoseError(device, pose, observed);
}

/**
 * Whether two consecutive readings are one hinge at rest in `half-open`. Both must classify as
 * `half-open`: two angles 0.2° apart on either side of the 179° boundary are two poses.
 */
function isSettledHalfOpenPair(observed: number, previous: number): boolean {
  return (
    foldPoseForHingeAngle(observed) === 'half-open' &&
    foldPoseForHingeAngle(previous) === 'half-open' &&
    Math.abs(observed - previous) <= IOS_FOLD_POSE_STABLE_DEGREES
  );
}

function hingePoseDetails(device: DeviceInfo, pose: FoldPose, observed: number | undefined) {
  return {
    deviceId: device.id,
    requestedPose: pose,
    observedPose: observed === undefined ? undefined : foldPoseForHingeAngle(observed),
    hingeAngleDegrees: observed,
  };
}

/** The budget ended with the hinge classified as some pose other than the one requested. */
function unverifiedPoseError(device: DeviceInfo, pose: FoldPose, observed: number | undefined) {
  return new AppError(
    'COMMAND_FAILED',
    `${device.name} did not reach the ${pose} pose: the simulator still reports a hinge angle of ${observed}°`,
    {
      ...hingePoseDetails(device, pose, observed),
      reason: FOLD_REASONS.poseUnverified.reason,
      hint: 'The simulator HID command completed, but the hinge did not follow. Verify that the selected Xcode and simulator runtime support foldable HID control, then retry.',
    },
  );
}

/** The hinge was seen `half-open` and never came to rest inside that interval. */
function unsettledPoseError(
  device: DeviceInfo,
  pose: FoldPose,
  observed: number,
  previous: number | undefined,
) {
  return new AppError(
    'COMMAND_FAILED',
    `${device.name} was observed ${pose} at ${observed}° but did not settle: ${IOS_FOLD_POSE_SETTLE_ATTEMPTS} hinge reads never held two consecutive angles within ${IOS_FOLD_POSE_STABLE_DEGREES}° of each other`,
    {
      ...hingePoseDetails(device, pose, observed),
      reason: APPLE_FOLD_POSE_REASONS.unsettled.reason,
      ...(previous === undefined ? {} : { previousHingeAngleDegrees: previous }),
      hint: POSE_UNSETTLED_HINT,
    },
  );
}

/**
 * Reads the lit panel until it is the panel the named pose lights: the `primary` panel when closed
 * and the other panel when open or half-open (ADR 0025). A pose whose panel is already lit settles
 * on the first read. A table that cannot show a panel switch, because it is unresolved or no panel
 * reports measured power, ends the poll at once.
 */
async function awaitPoseLitPanel(
  device: DeviceInfo,
  helper: FoldHelper,
  pose: FoldPose,
  signal: AbortSignal | undefined,
): Promise<AppleDeviceDisplay | undefined> {
  const posePanel = (inventory: AppleDisplayInventory) => {
    // Closing lights the primary panel at once, but the inner backlight stays on for seconds while
    // that panel shows nothing, so a lit primary panel is the closed pose's panel even beside it.
    const panel =
      pose === 'closed'
        ? inventory.displays.find((display) => display.primary && display.power === 'lit')
        : litPanelOf(inventory);
    return panel?.primary === (pose === 'closed') ? panel : undefined;
  };
  // CONSERVATIVE: The guest switches panel power after the hinge stop, so the first read can name
  // the panel lit before the fold; wait for the pose's panel and omit `screen` at the deadline.
  // Revisit only if the panel table reports the switch together with the hinge stop.
  const startedAtMs = Date.now();
  const settleDeadline = Deadline.fromTimeoutMs(IOS_FOLD_PANEL_SETTLE_TIMEOUT_MS, startedAtMs);
  const lastReadStart = Deadline.fromTimeoutMs(
    IOS_FOLD_PANEL_SETTLE_TIMEOUT_MS - IOS_FOLD_PANEL_LAST_READ_MS,
    startedAtMs,
  );
  const { value } = await pollUntilSettled({
    // Each read's timeout ends at the settle deadline, so the poll costs about one full read, plus
    // the 1 s kill grace when a read times out. A zero exec timeout means no timeout, so a read that
    // starts after the deadline still gets 1 ms.
    probe: () =>
      readGuestPanelTable(device, helper, signal, {
        timeoutMs: Math.max(settleDeadline.remainingMs(), 1),
      }),
    settled: (inventory) => !hasMeasuredPanelPower(inventory) || posePanel(inventory) !== undefined,
    deadline: lastReadStart,
    intervalMs: IOS_FOLD_PANEL_READ_INTERVAL_MS,
    signal,
  });
  return posePanel(value);
}

function hasMeasuredPanelPower(inventory: AppleDisplayInventory): boolean {
  return !inventory.unresolved && inventory.displays.some((display) => display.power !== 'unknown');
}

async function readGuestPanelTable(
  device: DeviceInfo,
  foldHelper: FoldHelper,
  signal: AbortSignal | undefined,
  options: { timeoutMs?: number } = {},
): Promise<AppleDisplayInventory> {
  return await queryAppleDisplayInventory(device, {
    signal,
    source: 'guest',
    foldHelper,
    timeoutMs: options.timeoutMs,
  });
}

function litPanelOf(inventory: AppleDisplayInventory): AppleDeviceDisplay | undefined {
  if (inventory.unresolved || inventory.ambiguous) return undefined;
  return inventory.activeDisplay;
}

/** The panel's native points: pixels divided by its own point scale, never rotated by orientation. */
function screenReport(display: AppleDeviceDisplay): FoldScreenReport {
  return {
    display: display.name,
    coordinateSpace: FOLD_SCREEN_COORDINATE_SPACE,
    widthPt: Math.round(display.widthPx / display.pointScale),
    heightPt: Math.round(display.heightPx / display.pointScale),
  };
}
