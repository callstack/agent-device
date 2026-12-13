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
import type { Control } from './control.ts';
import { parseViews, readDisplay } from './views.ts';

function xy(x: number, y: number) {
  return Math.round(x) + ' ' + Math.round(y);
}

async function readIme(control: Control, signal: AbortSignal) {
  const bytes = await control('input ime', signal);
  let state: unknown;
  try {
    state = JSON.parse(bytes.toString());
  } catch (error) {
    throw new AppError('COMMAND_FAILED', 'Invalid apksim IME response.', undefined, error);
  }
  if (
    !state ||
    typeof state !== 'object' ||
    !('imeRequestedVisible' in state) ||
    typeof state.imeRequestedVisible !== 'boolean'
  ) {
    throw new AppError('COMMAND_FAILED', 'Invalid apksim IME state.');
  }
  const inputType =
    'editorInputType' in state && typeof state.editorInputType === 'string'
      ? state.editorInputType
      : undefined;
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
  if (!editor || !matchesTarget(editor, point.target))
    throw new AppError('COMMAND_FAILED', 'The expected APKSim editor no longer covers the point.', {
      dispatched: 'no',
    });
  return editor;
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
  const field = point ? await readNode(control, signal, point, true) : undefined;
  try {
    if (point) {
      await send('input tap ' + xy(point.x, point.y));
      const focused = await readNode(control, signal, { ...point, target: field }, true);
      if (!focused?.focused)
        throw new AppError('COMMAND_FAILED', 'APKSim has no focused editor at the target.');
      await send('input key CTRL+A DEL');
    }
    if (text) await sendText(send, signal, text, delay, !point);
    if (point) {
      const after = await readNode(control, signal, { ...point, target: field }, true);
      if (after?.value !== text)
        throw new AppError('COMMAND_FAILED', 'APKSim did not confirm the requested text.');
    }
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
) {
  const deleting = allowDelete && text === '\b'.repeat(text.length);
  const chunks = delay ? Array.from(text) : [text];
  for (const [index, chunk] of chunks.entries()) {
    if (index) await sleep(delay, signal);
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
  const views = async (readSignal = signal) => parseViews(await control('dump-views', readSignal));
  const tap = async (x: number, y: number) => await send('input tap ' + xy(x, y));
  const swipe = async (x1: number, y1: number, x2: number, y2: number, ms: number) => {
    await send('input swipe ' + xy(x1, y1) + ' ' + xy(x2, y2) + ' ' + Math.round(ms));
  };
  return {
    ...createUnsupportedInteractor('apksim'),
    snapshot: async (options) => (await views(options?.signal)).snapshot,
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
  };
}
