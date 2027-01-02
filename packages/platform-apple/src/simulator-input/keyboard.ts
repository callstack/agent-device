import {
  KEYBOARD_PRESS_NAMED_KEYS,
  type KeyboardPress,
} from '@agent-device/contracts/input-validation';
import type {
  KeyboardRuntimeOperations,
  KeyboardActionInput,
} from '@agent-device/contracts/keyboard-runtime';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import {
  type ReasonTable,
  AppError,
  KEYBOARD_DISMISS_REASONS,
  discloseDispatch,
  discloseDispatchAfterSteps,
} from '@agent-device/kernel/errors';
import type { Rect, Point } from '@agent-device/kernel/snapshot';
import { focusedField, fieldTree, type AppField } from './fields.ts';

const INPUT_REASONS = {
  // The keyboard was still visible or could not be measured after dismissal.
  dismiss: { reason: 'keyboard_dismiss_unconfirmed' },
} as const satisfies ReasonTable<'simulator input'>;

export type KeyboardPlan = { field: AppField } & (
  | { key: (typeof KEYBOARD_PRESS_NAMED_KEYS)[number] }
  | { dismissKey: Point & { width: number; height: number } }
);

export function bindNativeKeyboard(
  owner: (
    app?: string,
    surface?: string,
  ) => Promise<{
    pid: number;
    generation: string;
    viewport: Rect;
    snapshot: SnapshotResult;
    send(plan: KeyboardPlan): Promise<void>;
  }>,
  signal: AbortSignal,
): KeyboardRuntimeOperations {
  const keyboardOwner = (input: KeyboardActionInput) =>
    owner(input.options?.appBundleId, input.execution?.surface);
  async function pressFieldKey(input: KeyboardActionInput, press?: KeyboardPress) {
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
    const { pid, snapshot, send } = await keyboardOwner(input);
    const field = focusedField(snapshot, pid);
    await send({ field, key });
  }
  function keyboardVisible({ keyboard }: SnapshotResult) {
    if (keyboard?.kind === 'visibility-only') return keyboard.visible;
    if (!keyboard || !['visible', 'derived', 'absent'].includes(keyboard.kind))
      throw discloseDispatch(
        new AppError(
          'OBSERVATION_UNAVAILABLE',
          'Could not determine whether the software keyboard is visible.',
        ),
        'no',
      );
    return keyboard.kind !== 'absent';
  }
  return {
    keyboardStatus: async (input) => ({
      kind: 'keyboard',
      visible: keyboardVisible((await keyboardOwner(input)).snapshot),
    }),
    keyboardDismiss: async (input) => {
      const { pid, generation, snapshot, viewport, send } = await keyboardOwner(input);
      if (!keyboardVisible(snapshot))
        return { kind: 'mechanism', wasVisible: false, visible: false, dismissed: false };
      const field = focusedField(snapshot, pid);
      const key = fieldTree(snapshot).find((n) => n.type === 'Key' && n.hittable && n.rect)?.rect;
      if (!key)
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
      await send({
        field,
        dismissKey: {
          width: viewport.width,
          height: viewport.height,
          x: key.x + key.width / 2,
          y: key.y + key.height / 2,
        },
      });
      try {
        const deadline = performance.now() + 1200;
        do {
          const next = await keyboardOwner(input);
          if (next.pid !== pid || next.generation !== generation) break;
          if (!keyboardVisible(next.snapshot))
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
  };
}
