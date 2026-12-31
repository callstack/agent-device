import {
  GESTURE_DURATION_MIN_MS,
  GESTURE_MAX_CONTACTS,
} from '@agent-device/contracts/gesture-plan-types';
import type {
  GesturePlanInput,
  GestureRuntimeOperations,
  GestureViewportInput,
} from '@agent-device/contracts/gesture-runtime';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import { type ReasonTable, AppError, discloseDispatch } from '@agent-device/kernel/errors';
import { inside, displayOwner } from './owner.ts';
import type { SimulatorContact } from './contact.ts';

const INPUT_REASONS = {
  // The simulator could not verify the requested gesture before dispatch.
  gesture: { reason: 'simulator_gesture_unproven' },
} as const satisfies ReasonTable<'simulator input'>;

// RunnerSwipePointerPath adds 100 ms to the lift offset. UIKit interpolates the
// two endpoints across that whole interval, including the nominal hold.
const SWIPE_TRAVEL_MS = 100;

function refuse(message: string): never {
  throw discloseDispatch(
    new AppError('COMMAND_FAILED', message, { reason: INPUT_REASONS.gesture.reason }),
    'no',
  );
}

export function nativeGestures(
  capture: (app: string) => Promise<SnapshotResult>,
  send: (
    pid: number,
    points: SimulatorContact['points'],
    viewport: { width: number; height: number },
  ) => Promise<void>,
): Omit<GestureRuntimeOperations, 'readDisplayDensity'> {
  async function owner({ options, execution, scope }: GestureViewportInput) {
    const app = options?.appBundleId;
    if (!app || execution?.surface === 'springboard' || scope === 'display')
      refuse('A gesture requires a foreground app session.');
    const current = displayOwner(await capture(app), app);
    if (
      !current ||
      current.snapshot.keyboard?.kind !== 'absent' ||
      !current.snapshot.keyboard.treeBound
    )
      refuse('A gesture requires an app with the keyboard hidden.');
    return { pid: current.pid, frame: { x: 0, y: 0, ...current.viewport } };
  }
  async function perform({ plan, options, execution }: GesturePlanInput) {
    if (plan.topology === 'single' && plan.contactOrigin)
      refuse('Only in-app gestures are supported.');
    const [first, ...rest] = plan.pointers;
    const { samples } = first;
    if (
      plan.durationMs < GESTURE_DURATION_MIN_MS ||
      samples.at(-1)?.offsetMs !== plan.durationMs ||
      plan.pointers.length > GESTURE_MAX_CONTACTS ||
      plan.pointers.some(
        (pointer, index) =>
          pointer.pointerId !== index || pointer.samples.length !== samples.length,
      )
    )
      refuse('The gesture timeline is invalid.');
    const { frame, pid } = await owner({ options, execution });
    const { viewport } = plan;
    if (
      viewport.x !== frame.x ||
      viewport.y !== frame.y ||
      viewport.width !== frame.width ||
      viewport.height !== frame.height
    )
      refuse('The gesture viewport changed.');
    const swipe = plan.topology === 'single' && plan.executionProfile === 'endpoint-hold';
    if (swipe && samples.length !== 2) refuse('An endpoint swipe requires exactly two points.');
    const points = samples.map(({ point, offsetMs: ms }, index) => {
      if (!inside(frame, point.x, point.y)) refuse('The gesture leaves the app viewport.');
      const primary = {
        x: point.x,
        y: point.y,
        ms: swipe && index === 1 ? ms + SWIPE_TRAVEL_MS : ms,
      };
      if (!rest.length) return primary;
      const additional = rest.map((pointer) => {
        const sample = pointer.samples[index];
        if (!sample || sample.offsetMs !== ms || !inside(frame, sample.point.x, sample.point.y))
          refuse('Every finger must follow the same timeline inside the app viewport.');
        return sample.point;
      });
      return { ...primary, additional };
    });
    await send(pid, points, frame);
  }
  return {
    gestureViewport: async (input) => (await owner(input)).frame,
    performGesturePlan: perform,
    performDirectionalFlingPlan: perform,
    performTargetAuthoredDrag: perform,
    performMultiTouchGesturePlan: perform,
  };
}
