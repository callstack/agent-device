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
import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
import { inside, portraitOwner } from './owner.ts';
import type { SimulatorContact } from './contact.ts';

// RunnerSwipePointerPath moves for 100 ms. The plan duration is the hold at the destination.
const SWIPE_TRAVEL_MS = 100;

function refuse(message: string): never {
  throw discloseDispatch(
    new AppError('COMMAND_FAILED', message, { reason: 'simulator_gesture_unproven' }),
    'no',
  );
}

export function nativeGestures(
  capture: (app: string) => Promise<SnapshotResult>,
  send: (pid: number, points: SimulatorContact['points']) => Promise<void>,
): Omit<GestureRuntimeOperations, 'readDisplayDensity'> {
  async function owner({ options, execution, scope }: GestureViewportInput) {
    const app = options?.appBundleId;
    if (!app || execution?.surface === 'springboard' || scope === 'display')
      refuse('A gesture requires a foreground app session.');
    const current = portraitOwner(await capture(app), app);
    if (
      !current ||
      current.snapshot.keyboard?.kind !== 'absent' ||
      !current.snapshot.keyboard.treeBound
    )
      refuse('A gesture requires a portrait app with the keyboard hidden.');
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
    const points = samples.map(({ point, offsetMs: ms }, index) => {
      if (!inside(frame, point.x, point.y)) refuse('The gesture leaves the app viewport.');
      const primary = { x: point.x, y: point.y, ms };
      if (!rest.length) return primary;
      const additional = rest.map((pointer) => {
        const sample = pointer.samples[index];
        if (!sample || sample.offsetMs !== ms || !inside(frame, sample.point.x, sample.point.y))
          refuse('Every finger must follow the same timeline inside the app viewport.');
        return sample.point;
      });
      return { ...primary, additional };
    });
    if (plan.topology === 'single' && plan.executionProfile === 'endpoint-hold') {
      const [start, end] = points;
      if (!start || !end || points.length !== 2)
        refuse('An endpoint swipe requires exactly two points.');
      return send(pid, [
        start,
        { ...end, ms: SWIPE_TRAVEL_MS },
        { ...end, ms: SWIPE_TRAVEL_MS + plan.durationMs },
      ]);
    }
    await send(pid, points);
  }
  return {
    gestureViewport: async (input) => (await owner(input)).frame,
    performGesturePlan: perform,
    performDirectionalFlingPlan: perform,
    performTargetAuthoredDrag: perform,
    performMultiTouchGesturePlan: perform,
  };
}
