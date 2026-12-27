import type { ElementTextTarget } from '@agent-device/contracts/element-text-runtime';
import { deviceRotationSurfaceDegrees } from '@agent-device/contracts/device';
import type { Interactor } from '@agent-device/contracts/interactor-types';
import { DEFAULT_MOBILE_SCROLL_DURATION_MS } from '@agent-device/contracts/scroll-command';
import { buildScrollGesturePlan } from '@agent-device/contracts/scroll-gesture';
import { createUnsupportedInteractor } from '@agent-device/contracts/unsupported-interactor';
import { singlePointerPlanEndpoints } from '@agent-device/gestures/gesture-plan';
import { writeHostBinaryFile } from '@agent-device/host-kit/host-file';
import { Deadline, pollUntilSettled, sleep } from '@agent-device/host-kit/retry';
import {
  AppError,
  discloseDispatchAfterSteps,
  KEYBOARD_DISMISS_REASONS,
} from '@agent-device/kernel/errors';
import { containsPoint } from '@agent-device/kernel/rect';
import { isRecord } from '@agent-device/kernel/record';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { isMaskedFillText } from '../fill-diagnostics.ts';
import { setApksimAppearance } from './appearance.ts';
import { parseApksimJson, type Control } from './control.ts';
import { captureViews, parseViews, readDisplay } from './views.ts';

const EDITOR_UPDATE_TIMEOUT_MS = 2_000;
/** More UTF-16 units than a field holds. The editor stops at the start and the end of its text. */
const WHOLE_FIELD = 1_000_000;

function xy(x: number, y: number) {
  return Math.round(x) + ' ' + Math.round(y);
}

async function readIme(control: Control, signal: AbortSignal) {
  const state = parseApksimJson(await control('input ime', signal));
  if (!isRecord(state) || typeof state.imeRequestedVisible !== 'boolean')
    throw new AppError('COMMAND_FAILED', 'Invalid apksim IME state.');
  const inputType = typeof state.editorInputType === 'string' ? state.editorInputType : undefined;
  // React Native can leave the visibility request set after focus leaves the editor (TYPE_NULL).
  return {
    kind: 'ime-probe' as const,
    visible: state.imeRequestedVisible && inputType !== '0x0',
    inputType,
  };
}

async function dismissIme(control: Control, signal: AbortSignal) {
  const before = await readIme(control, signal);
  if (!before.visible) return { ...before, wasVisible: false, dismissed: false, attempts: 0 };
  let attempts = 0;
  try {
    // BACK can finish the activity. The first Tab can focus a second editor.
    while (attempts < 2) {
      await control('input key TAB', signal);
      attempts += 1;
      const after = await pollUntilSettled({
        probe: async () => await readIme(control, signal),
        settled: (state) => !state.visible,
        intervalMs: 25,
        deadline: Deadline.fromTimeoutMs(250),
        signal,
      });
      if (after.settled) return { ...after.value, wasVisible: true, dismissed: true, attempts };
    }
  } catch (error) {
    throw discloseDispatchAfterSteps(error, attempts);
  }
  throw new AppError('UNSUPPORTED_OPERATION', 'The app still requests the keyboard after Tab.', {
    reason: KEYBOARD_DISMISS_REASONS.unavailable.reason,
    dispatched: 'unknown',
    attempts,
  });
}

type TextPoint = { x: number; y: number; target?: ElementTextTarget };

function matchesTarget(node: ElementTextTarget, target?: ElementTextTarget) {
  return (
    (!target?.identifier || target.identifier === node.identifier) &&
    (!target?.type || target.type === node.type) &&
    (!target?.bundleId || target.bundleId === node.bundleId)
  );
}

async function readNode(
  control: Control,
  signal: AbortSignal,
  point: TextPoint,
  editorOnly: boolean,
) {
  const { snapshot } = parseViews(await control('dump-views', signal));
  const candidates = snapshot.nodes
    .reverse()
    .filter((n) => n.visibleToUser !== false && n.rect && containsPoint(n.rect, point.x, point.y));
  if (!editorOnly)
    return candidates.find((n) => (n.editable || n.label) && matchesTarget(n, point.target));
  const editor = candidates.find((n) => n.editable);
  return editor && matchesTarget(editor, point.target) ? editor : undefined;
}

function showsText(editor: RawSnapshotNode, text: string) {
  if (editor.value === text) return true;
  // A password field shows one mask character for each UTF-16 unit, so only the length can agree.
  return isMaskedFillText(editor.value) && editor.value?.length === text.length;
}

async function waitForEditor(
  control: Control,
  signal: AbortSignal,
  point: TextPoint,
  settled: (editor: RawSnapshotNode) => boolean,
) {
  // Input reaches the focused editor before the app draws it, so wait for that editor to show it.
  // A probe that gets no answer must not outlast the wait. AbortSignal.timeout ignores fake timers.
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), EDITOR_UPDATE_TIMEOUT_MS);
  const probeSignal = AbortSignal.any([signal, budget.signal]);
  try {
    const result = await pollUntilSettled({
      probe: async () => await readNode(control, probeSignal, point, true),
      settled: (editor) => editor?.focused === true && settled(editor),
      intervalMs: 25,
      deadline: Deadline.fromTimeoutMs(EDITOR_UPDATE_TIMEOUT_MS),
      signal,
    });
    return result.settled;
  } catch (error) {
    if (budget.signal.aborted && !signal.aborted) return false;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function enterText(
  control: Control,
  signal: AbortSignal,
  text: string,
  delay = 0,
  point?: TextPoint,
) {
  let sent = 0;
  async function send(line: string) {
    await control(line, signal);
    sent++;
  }
  const editor = point && { ...point, target: await readNode(control, signal, point, true) };
  if (editor && !editor.target)
    throw new AppError('COMMAND_FAILED', 'The expected APKSim editor no longer covers the point.', {
      dispatched: 'no',
    });
  try {
    if (editor) {
      await send('input tap ' + xy(editor.x, editor.y));
      if (!(await waitForEditor(control, signal, editor, () => true)))
        throw new AppError('COMMAND_FAILED', 'APKSim has no focused editor at the target.');
      // The text that follows uses the same input connection, so it arrives after the delete.
      await send(`input delete ${WHOLE_FIELD} ${WHOLE_FIELD}`);
      // A frame from before the delete, or a partial delete, would let the new text look confirmed.
      if (!(await waitForEditor(control, signal, editor, (e) => !e.value)))
        throw new AppError('COMMAND_FAILED', 'APKSim did not clear the focused field.');
    }
    if (!text) return;
    // A delayed fill sends one character at a time, and the app may move focus after any of them.
    const stillFocused =
      editor &&
      (async () => {
        if (!(await waitForEditor(control, signal, editor, () => true)))
          throw new AppError('COMMAND_FAILED', 'Focus left the APKSim editor during fill.');
      });
    await sendText(send, signal, text, delay, !editor, stillFocused);
    if (editor && !(await waitForEditor(control, signal, editor, (e) => showsText(e, text))))
      throw new AppError('COMMAND_FAILED', 'APKSim did not confirm the requested text.');
  } catch (error) {
    throw discloseDispatchAfterSteps(error, sent);
  }
}

async function sendText(
  send: (line: string) => Promise<void>,
  signal: AbortSignal,
  text: string,
  delay: number,
  allowDelete: boolean,
  beforeNext?: () => Promise<void>,
) {
  const deleting = allowDelete && text === '\b'.repeat(text.length);
  const chunks = delay ? Array.from(text) : [text];
  for (const [index, chunk] of chunks.entries()) {
    if (index) {
      await sleep(delay, signal);
      await beforeNext?.();
    }
    if (!deleting) await send('input text ' + JSON.stringify(chunk));
    else
      for (let i = 0; i < chunk.length; i += 24)
        await send('input key' + ' DEL'.repeat(Math.min(24, chunk.length - i)));
  }
}

export function apksimInteractor(control: Control, signal: AbortSignal): Interactor {
  const send = async (line: string) => {
    await control(line, signal);
  };
  const tap = async (x: number, y: number) => await send('input tap ' + xy(x, y));
  const swipe = async (x1: number, y1: number, x2: number, y2: number, ms: number) => {
    await send('input swipe ' + xy(x1, y1) + ' ' + xy(x2, y2) + ' ' + Math.round(ms));
  };
  const unsupported = createUnsupportedInteractor('apksim');
  return {
    ...unsupported,
    snapshot: async (options) => await captureViews(control, options?.signal ?? signal),
    screenshot: async (out, options) => {
      if (options?.stabilize || options?.normalizeStatusBar)
        throw new AppError('UNSUPPORTED_OPERATION', 'apksim has no system status bar.');
      const png = await control('screenshot', signal);
      if (!png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
        throw new AppError('COMMAND_FAILED', 'Invalid apksim PNG.');
      await writeHostBinaryFile(out, png);
    },
    tap,
    focus: tap,
    type: async (text, delay) => await enterText(control, signal, text, delay),
    longPress: async (x, y, ms = 800) => {
      const point = xy(x, y);
      await send('input down ' + point);
      try {
        await sleep(ms, signal);
        await send('input up ' + point);
      } catch (error) {
        await control('input cancel ' + point).catch(() => undefined);
        throw discloseDispatchAfterSteps(error, 1);
      }
    },
    fill: async (x, y, text, delay, options) =>
      await enterText(control, signal, text, delay, { x, y, target: options?.target }),
    readTextAtPoint: async (point, options) => {
      const node = await readNode(
        control,
        options?.signal ?? signal,
        { ...point, target: options?.target },
        false,
      );
      return node?.value ?? node?.label ?? node?.text;
    },
    keyboardStatus: async () => await readIme(control, signal),
    keyboardDismiss: async () => await dismissIme(control, signal),
    keyboardEnter: async () => {
      await send('input key ENTER');
      return { kind: 'android-acknowledged' };
    },
    back: async () => await send('back'),
    gestureViewport: async () => ({ x: 0, y: 0, ...(await readDisplay(control, signal)).viewport }),
    readDisplayDensity: async (options) =>
      (await readDisplay(control, options?.signal ?? signal)).pixelDensity,
    performGesture: async (plan) => {
      if (plan.topology !== 'single' || plan.pointers[0].samples.length !== 2 || plan.contactOrigin)
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          'APKSim supports only straight single-pointer swipes and stationary long presses.',
        );
      const { start, end } = singlePointerPlanEndpoints(plan);
      await swipe(start.x, start.y, end.x, end.y, plan.durationMs);
    },
    scroll: async (direction, options) => {
      const { width, height } = (await readDisplay(control, signal)).viewport;
      const plan = buildScrollGesturePlan({
        direction,
        amount: options?.amount,
        pixels: options?.pixels,
        container: options?.containerRect,
        referenceWidth: width,
        referenceHeight: height,
      });
      await swipe(
        plan.x1,
        plan.y1,
        plan.x2,
        plan.y2,
        options?.durationMs ?? DEFAULT_MOBILE_SCROLL_DURATION_MS,
      );
      return { ...plan };
    },
    setOrientation: async (orientation) => {
      await send('rotate ' + deviceRotationSurfaceDegrees(orientation));
      return { orientation };
    },
    setSetting: async (setting, state, ...rest) =>
      setting === 'appearance'
        ? await setApksimAppearance(control, signal, state)
        : await unsupported.setSetting(setting, state, ...rest),
  };
}
