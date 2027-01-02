import {
  GESTURE_DURATION_MIN_MS,
  GESTURE_DURATION_MAX_MS,
  GESTURE_MAX_CONTACTS,
  type MultiTouchGesturePlan,
} from '@agent-device/contracts/gesture-plan-types';
import type {
  GestureRuntimeOperations,
  GestureViewportInput,
} from '@agent-device/contracts/gesture-runtime';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import { type ReasonTable, AppError, discloseDispatch } from '@agent-device/kernel/errors';
import { displayOwner, inside } from './owner.ts';
import { sendSimulatorContact, type SimulatorContact } from './contact.ts';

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

function frames({ pointers, viewport, durationMs }: MultiTouchGesturePlan) {
  const [first, ...others] = pointers;
  const { samples } = first;
  if (
    durationMs < GESTURE_DURATION_MIN_MS ||
    durationMs > GESTURE_DURATION_MAX_MS ||
    samples.at(-1)?.offsetMs !== durationMs ||
    pointers.length < 2 ||
    pointers.length > GESTURE_MAX_CONTACTS ||
    pointers.some((p, index) => p.pointerId !== index || p.samples.length !== samples.length)
  )
    refuse('The gesture timeline is invalid.');
  return samples.map(({ point, offsetMs: ms }, index) => {
    if (!inside(viewport, point.x, point.y)) refuse('The gesture leaves the app viewport.');
    const additional = others.map((pointer) => {
      const sample = pointer.samples[index];
      if (!sample || sample.offsetMs !== ms || !inside(viewport, sample.point.x, sample.point.y))
        refuse('Every finger must follow the same timeline inside the app viewport.');
      return sample.point;
    });
    return { x: point.x, y: point.y, ms, additional };
  });
}

export function bindMultiTouch(
  target: Pick<SimulatorContact, 'address' | 'runtimeLifetime' | 'signal'>,
  capture: (app: string) => Promise<SnapshotResult>,
): Pick<GestureRuntimeOperations, 'gestureViewport' | 'performMultiTouchGesturePlan'> {
  async function owner({ options, execution, scope }: GestureViewportInput) {
    const app = options?.appBundleId;
    if (
      !app ||
      app === 'com.apple.springboard' ||
      execution?.surface === 'springboard' ||
      scope === 'display'
    )
      refuse('A gesture requires a foreground app session.');
    const snapshot = await capture(app).catch((error: unknown) => {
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
    performMultiTouchGesturePlan: async (input) => {
      const previous = measured;
      measured = undefined;
      const { plan } = input;
      if (plan.topology !== 'multi') refuse('A multi-touch plan is required.');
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
        beforeDispatch: async () => {
          const fresh = await owner(input);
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
