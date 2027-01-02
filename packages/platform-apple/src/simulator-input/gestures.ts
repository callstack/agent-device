import {
  GESTURE_DURATION_MIN_MS,
  GESTURE_DURATION_MAX_MS,
  GESTURE_MAX_CONTACTS,
  type GesturePlan,
} from '@agent-device/contracts/gesture-plan-types';
import type {
  GestureRuntimeOperations,
  GestureViewportInput,
} from '@agent-device/contracts/gesture-runtime';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import { type ReasonTable, AppError, discloseDispatch } from '@agent-device/kernel/errors';
import { displayOwner, inside } from './owner.ts';
import { SWIPE_TRAVEL_MS, sendSimulatorContact, type SimulatorContact } from './contact.ts';

const INPUT_REASONS = {
  // The simulator could not verify the gesture before dispatch.
  gesture: { reason: 'simulator_gesture_unproven' },
} as const satisfies ReasonTable<'simulator input'>;

function refuse(message: string): never {
  throw discloseDispatch(
    new AppError('COMMAND_FAILED', message, { reason: INPUT_REASONS.gesture.reason }),
    'no',
  );
}

function frames(plan: GesturePlan) {
  const { pointers, viewport, durationMs } = plan;
  const swipe = plan.topology === 'single' && plan.executionProfile === 'endpoint-hold';
  const [first, ...others] = pointers;
  const { samples } = first;
  if (
    durationMs < GESTURE_DURATION_MIN_MS ||
    durationMs > GESTURE_DURATION_MAX_MS ||
    samples.at(-1)?.offsetMs !== durationMs ||
    (swipe && samples.length !== 2) ||
    (plan.topology === 'multi' ? pointers.length < 2 : pointers.length !== 1) ||
    pointers.length > GESTURE_MAX_CONTACTS ||
    pointers.some((p, index) => p.pointerId !== index || p.samples.length !== samples.length)
  )
    refuse('The gesture timeline is invalid.');
  return samples.map(({ point, offsetMs: ms }, index) => {
    if (!inside(viewport, point.x, point.y)) refuse('The gesture leaves the app viewport.');
    if (!others.length) return { ...point, ms: swipe && index === 1 ? ms + SWIPE_TRAVEL_MS : ms };
    const additional = others.map((pointer) => {
      const sample = pointer.samples[index];
      if (!sample || sample.offsetMs !== ms || !inside(viewport, sample.point.x, sample.point.y))
        refuse('Every finger must follow the same timeline inside the app viewport.');
      return sample.point;
    });
    return { x: point.x, y: point.y, ms, additional };
  });
}

export function bindNativeGestures(
  target: Pick<SimulatorContact, 'address' | 'runtimeLifetime' | 'signal'>,
  capture: (app: string, signal?: AbortSignal) => Promise<SnapshotResult>,
): Pick<GestureRuntimeOperations, 'gestureViewport' | 'performGesturePlan'> {
  async function owner({ options, execution, scope }: GestureViewportInput, signal?: AbortSignal) {
    const app = options?.appBundleId;
    if (
      !app ||
      app === 'com.apple.springboard' ||
      execution?.surface === 'springboard' ||
      scope === 'display'
    )
      refuse('A gesture requires a foreground app session.');
    const snapshot = await capture(app, signal).catch((error: unknown) => {
      if (error instanceof AppError) throw discloseDispatch(error, 'no');
      throw error;
    });
    const current = displayOwner(snapshot, app);
    const generation = snapshot.comparisonIdentity?.lineage.generation;
    if (
      !current ||
      !generation ||
      snapshot.keyboard?.kind !== 'absent' ||
      !snapshot.keyboard.treeBound
    )
      refuse('A gesture requires a verified foreground app with the keyboard hidden.');
    return { ...current, generation, app };
  }

  let measured: Awaited<ReturnType<typeof owner>> | undefined;
  return {
    gestureViewport: async (input) => {
      measured = undefined;
      measured = await owner(input);
      return measured.viewport;
    },
    performGesturePlan: async (input) => {
      const previous = measured;
      measured = undefined;
      const { plan } = input;
      if (plan.topology === 'single' && plan.contactOrigin)
        refuse('Only in-app gestures are supported.');
      const current = previous ?? (await owner(input));
      const { viewport, pid, generation, app } = current;
      if (
        input.options?.appBundleId !== app ||
        input.execution?.surface === 'springboard' ||
        plan.viewport.x !== viewport.x ||
        plan.viewport.y !== viewport.y ||
        plan.viewport.width !== viewport.width ||
        plan.viewport.height !== viewport.height
      )
        refuse('The gesture target or viewport changed.');
      await sendSimulatorContact({
        ...target,
        expectedPid: pid,
        viewport,
        points: frames(plan),
        beforeDispatch: async (signal) => {
          const fresh = await owner(input, signal);
          if (
            pid !== fresh.pid ||
            generation !== fresh.generation ||
            viewport.width !== fresh.viewport.width ||
            viewport.height !== fresh.viewport.height
          )
            refuse('The gesture owner or viewport changed before dispatch.');
        },
      });
    },
  };
}
