import { setTimeout as pause } from 'node:timers/promises';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import {
  AppError,
  asAppError,
  discloseDispatch,
  discloseDispatchAfterSteps,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { Point, RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { appField, fieldTree, focusedField, verifySameFocus, type AppField } from './fields.ts';
import { displayOwner, refuse } from './owner.ts';
import { bindNativeKeyboard, type KeyboardPlan } from './keyboard.ts';

const INPUT_REASONS = {
  // The simulator could not confirm focus after the press.
  focus: { reason: 'simulator_focus_unconfirmed' },
} as const satisfies ReasonTable<'simulator input'>;

export type NativeTextOperations = Pick<
  PlatformRuntimeOperations,
  | 'typeText'
  | 'fillPoint'
  | 'focusPoint'
  | 'keyboardPress'
  | 'keyboardDismiss'
  | 'keyboardEnter'
  | 'keyboardStatus'
>;

export type TextPlan =
  | KeyboardPlan
  | ({ text: string; delayMs: number } & ({ fill: AppField } | { focus: AppField }));

type TextContext = {
  signal: AbortSignal;
  capture(app: string, signal: AbortSignal): Promise<SnapshotResult>;
  receiver(
    app: string,
    point: Point,
    snapshot: SnapshotResult,
  ): Promise<{
    node: RawSnapshotNode;
    press(ms: number): Promise<void>;
  }>;
  send(
    pid: number,
    plan: TextPlan,
    beforeDispatch: (signal: AbortSignal) => Promise<void>,
  ): Promise<void>;
};

function validateText(text: string, delayMs: number, field: AppField, fill: boolean) {
  if (
    (!fill && (!text || field.secure)) ||
    (field.secure && /[^ -~]/u.test(text)) ||
    text.length > 1024 ||
    /[\p{Cs}\p{Cc}\p{Zl}\p{Zp}]/u.test(field.multiline ? text.replaceAll('\n', '') : text) ||
    !Number.isInteger(delayMs) ||
    delayMs < 0 ||
    delayMs > 10_000
  )
    throw discloseDispatch(
      new AppError(
        'INVALID_ARGS',
        'Use up to 1024 UTF-16 units without control characters except LF in multiline editors. Secure fields require fill with printable ASCII. Use 0–10000 ms between characters.',
      ),
      'no',
    );
  if (delayMs) {
    const count = Array.from(new Intl.Segmenter().segment(text)).length;
    if (Math.max(0, count - 1) * delayMs + count * 50 > 16_000)
      throw discloseDispatch(
        new AppError(
          'INVALID_ARGS',
          'Delayed entry exceeds 16 seconds. Shorten the text or reduce --delay-ms.',
        ),
        'no',
      );
  }
}

export function bindNativeText({
  capture,
  receiver,
  send: dispatch,
  signal,
}: TextContext): NativeTextOperations {
  async function readOwner(app: string, readSignal: AbortSignal) {
    try {
      const snapshot = await capture(app, readSignal);
      const display = displayOwner(snapshot, app);
      const generation = snapshot.comparisonIdentity?.lineage.generation;
      if (!display || !generation) refuse('foreground display owner is unknown');
      return { ...display, snapshot, generation };
    } catch (error) {
      throw discloseDispatch(asAppError(error), 'no');
    }
  }

  async function resolveReceiver(app: string, point: Point, snapshot: SnapshotResult) {
    try {
      return await receiver(app, point, snapshot);
    } catch (error) {
      throw discloseDispatch(asAppError(error), 'no');
    }
  }

  async function owner(app: string | undefined, surface?: string) {
    if (!app || app === 'com.apple.springboard' || surface === 'springboard')
      refuse('an app session is required');
    const prior = await readOwner(app, signal);
    const send = (plan: TextPlan) =>
      dispatch(prior.pid, plan, async (checkSignal) => {
        const current = await readOwner(app, checkSignal);
        if (current.pid !== prior.pid || current.generation !== prior.generation)
          refuse('the foreground app changed before dispatch');
        const field = 'field' in plan ? plan.field : 'fill' in plan ? plan.fill : plan.focus;
        verifySameFocus(prior.snapshot, current.snapshot, prior.pid, field);
      });
    return { ...prior, app, send };
  }

  return {
    ...bindNativeKeyboard(owner, signal),
    async focusPoint({ point, options, execution }) {
      const { app, snapshot, pid, generation } = await owner(
        options?.appBundleId,
        execution?.surface,
      );
      const { node, press } = await resolveReceiver(app, point, snapshot);
      const field = appField(node, snapshot, pid);
      await press(20);
      try {
        // The touch receipt can arrive before UIKit changes first responder.
        const deadline = performance.now() + 350;
        do {
          const after = await owner(app);
          if (pid !== after.pid || generation !== after.generation) break;
          if (fieldTree(after.snapshot).some((n) => n.focused)) {
            const focus = focusedField(after.snapshot, pid);
            if (
              focus.identifier === field.identifier &&
              focus.secure === field.secure &&
              focus.multiline === field.multiline
            )
              return;
            break;
          }
          await pause(25, undefined, { signal });
        } while (performance.now() < deadline);
        throw new AppError(
          'OBSERVATION_UNAVAILABLE',
          'The tap was delivered but field focus could not be verified.',
          { reason: INPUT_REASONS.focus.reason },
        );
      } catch (error) {
        throw discloseDispatchAfterSteps(error, 1);
      }
    },
    async fillPoint({
      point,
      text,
      delayMs,
      target,
      execution,
      appBundleId,
      allowNonHittableCoordinateFallback,
    }) {
      if (
        !target?.identifier ||
        allowNonHittableCoordinateFallback ||
        (target.bundleId && target.bundleId !== appBundleId)
      )
        refuse('fill requires an identified field in the session app');
      const { app, snapshot, pid, send } = await owner(appBundleId, execution?.surface);
      const { node, press } = await resolveReceiver(app, point, snapshot);
      const fill = appField(node, snapshot, pid);
      if (target.identifier !== fill.identifier || target.type !== node.type)
        refuse('field changed before fill');
      validateText(text, delayMs, fill, true);
      if (!node.focused) await press(50);
      try {
        await send({ text, delayMs, fill });
      } catch (error) {
        throw discloseDispatchAfterSteps(error, node.focused ? 0 : 1);
      }
    },
    async typeText({ text, delayMs, options, execution }) {
      const { pid, snapshot, send } = await owner(options?.appBundleId, execution?.surface);
      const focus = focusedField(snapshot, pid);
      validateText(text, delayMs, focus, false);
      await send({ text, delayMs, focus });
    },
  };
}
