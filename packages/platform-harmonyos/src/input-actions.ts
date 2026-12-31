import type { DeviceRotation } from '@agent-device/contracts/device';
import type { GesturePlan } from '@agent-device/contracts/gesture-plan-types';
import type { ScrollContainerTarget } from '@agent-device/contracts/scroll-command';
import {
  type ScrollDirection,
  buildScrollGesturePlan,
} from '@agent-device/contracts/scroll-gesture';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  AppError,
  createRequestCanceledError,
  discloseDispatchAfterSteps,
} from '@agent-device/kernel/errors';
import type { Point } from '@agent-device/kernel/snapshot';
import { setTimeout as sleep } from 'node:timers/promises';
import type { HarmonyHdcRunner } from './hdc.ts';
import { invalidateHarmonyGestureViewport, readHarmonyGestureViewport } from './snapshot.ts';

const DEFAULT_SCROLL_VELOCITY_PX_PER_SECOND = 300;
const KEYCODE_ENTER = 2054;

export async function pressHarmony(
  hdc: HarmonyHdcRunner,
  device: DeviceInfo,
  x: number,
  y: number,
): Promise<void> {
  await hdc.runShell(device, ['uitest', 'uiInput', 'click', x, y]);
}

export async function doubleClickHarmony(
  hdc: HarmonyHdcRunner,
  device: DeviceInfo,
  x: number,
  y: number,
): Promise<void> {
  await hdc.runShell(device, ['uitest', 'uiInput', 'doubleClick', x, y]);
}

export async function longPressHarmony(
  hdc: HarmonyHdcRunner,
  device: DeviceInfo,
  x: number,
  y: number,
  _durationMs = 800,
): Promise<void> {
  // API 24's native longClick produces the actual ArkUI long-press gesture. A
  // stationary swipe returns success but does not dispatch LongPressGesture on
  // either verified target, so do not treat it as an equivalent fallback.
  await hdc.runShell(device, ['uitest', 'uiInput', 'longClick', x, y]);
}

async function sendPacedHarmonyText(
  hdc: HarmonyHdcRunner,
  device: DeviceInfo,
  text: string,
  delayMs: number,
  sendFirst: (chunk: string) => Promise<unknown>,
  signal?: AbortSignal,
): Promise<void> {
  const [first = '', ...rest] = delayMs > 0 ? Array.from(text) : [text];
  const runOptions = signal ? { signal } : undefined;
  let dispatchedSteps = 0;
  try {
    signal?.throwIfAborted();
    await sendFirst(first);
    dispatchedSteps += 1;
    for (const char of rest) {
      await sleep(delayMs, undefined, { signal });
      signal?.throwIfAborted();
      await hdc.runShell(device, ['uitest', 'uiInput', 'text', char], runOptions);
      dispatchedSteps += 1;
    }
  } catch (error) {
    const failure =
      !(error instanceof AppError) && signal?.aborted
        ? signal.reason instanceof AppError
          ? signal.reason
          : createRequestCanceledError(undefined, error)
        : error;
    throw discloseDispatchAfterSteps(failure, dispatchedSteps);
  }
}

export async function typeHarmony(
  hdc: HarmonyHdcRunner,
  device: DeviceInfo,
  text: string,
  delayMs = 0,
  signal?: AbortSignal,
): Promise<void> {
  const runOptions = signal ? { signal } : undefined;
  await sendPacedHarmonyText(
    hdc,
    device,
    text,
    delayMs,
    (chunk) => hdc.runShell(device, ['uitest', 'uiInput', 'text', chunk], runOptions),
    signal,
  );
}

export async function fillHarmony(
  hdc: HarmonyHdcRunner,
  device: DeviceInfo,
  x: number,
  y: number,
  text: string,
  delayMs = 0,
  signal?: AbortSignal,
): Promise<void> {
  // `inputText` focuses the exact point before writing. It is the supported API 24
  // path and avoids relying on desktop-only Ctrl+A key aliases.
  const runOptions = signal ? { signal } : undefined;
  await sendPacedHarmonyText(
    hdc,
    device,
    text,
    delayMs,
    (chunk) => hdc.runShell(device, ['uitest', 'uiInput', 'inputText', x, y, chunk], runOptions),
    signal,
  );
}

export async function scrollHarmony(
  hdc: HarmonyHdcRunner,
  device: DeviceInfo,
  direction: ScrollDirection,
  options?: { amount?: number; pixels?: number; durationMs?: number } & ScrollContainerTarget,
): Promise<Record<string, unknown>> {
  const viewport = await readHarmonyGestureViewport(hdc, device);
  const plan = buildScrollGesturePlan({
    direction,
    amount: options?.amount,
    pixels: options?.pixels,
    referenceWidth: viewport.width,
    referenceHeight: viewport.height,
    referenceOrigin: { x: viewport.x, y: viewport.y },
    ...(options?.containerRect === undefined ? {} : { container: options.containerRect }),
  });
  await hdc.runShell(device, [
    'uitest',
    'uiInput',
    'swipe',
    plan.x1,
    plan.y1,
    plan.x2,
    plan.y2,
    options?.durationMs === undefined
      ? DEFAULT_SCROLL_VELOCITY_PX_PER_SECOND
      : uiInputVelocity({ x: plan.x1, y: plan.y1 }, { x: plan.x2, y: plan.y2 }, options.durationMs),
  ]);
  return plan;
}

/** `uiInput` takes px/s, and replaces a value outside 200-40000 with its own default. */
function uiInputVelocity(start: Point, end: Point, durationMs: number): number {
  const distance = Math.hypot(end.x - start.x, end.y - start.y);
  return Math.max(200, Math.min(40_000, Math.round((distance / durationMs) * 1_000)));
}

/** Lowers HDC's public one-pointer primitives from a shared semantic plan. */
export async function performHarmonyGesture(
  hdc: HarmonyHdcRunner,
  device: DeviceInfo,
  plan: GesturePlan,
): Promise<Record<string, unknown>> {
  if (plan.topology !== 'single') {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'HarmonyOS HDC does not support multi-touch gestures',
    );
  }
  const samples = plan.pointers[0].samples;
  const start = samples[0];
  const end = samples.at(-1);
  if (!start || !end) {
    throw new AppError('COMMAND_FAILED', 'HarmonyOS gesture plan has no pointer endpoints');
  }
  const velocity = uiInputVelocity(start.point, end.point, plan.durationMs);
  const command = plan.intent === 'fling' ? 'fling' : 'swipe';
  await hdc.runShell(device, [
    'uitest',
    'uiInput',
    command,
    Math.round(start.point.x),
    Math.round(start.point.y),
    Math.round(end.point.x),
    Math.round(end.point.y),
    velocity,
  ]);
  return { backend: 'harmonyos-hdc-uiinput', command, velocity, viewport: plan.viewport };
}

export async function backHarmony(hdc: HarmonyHdcRunner, device: DeviceInfo): Promise<void> {
  await hdc.runShell(device, ['uitest', 'uiInput', 'keyEvent', 'Back']);
  invalidateHarmonyGestureViewport(device);
}

export async function homeHarmony(hdc: HarmonyHdcRunner, device: DeviceInfo): Promise<void> {
  await hdc.runShell(device, ['uitest', 'uiInput', 'keyEvent', 'Home']);
  invalidateHarmonyGestureViewport(device);
}

export async function appSwitcherHarmony(hdc: HarmonyHdcRunner, device: DeviceInfo): Promise<void> {
  await hdc.runShell(device, ['uitest', 'uiInput', 'keyEvent', 'Recent']);
  invalidateHarmonyGestureViewport(device);
}

export async function pressHarmonyKeyboardKey(
  hdc: HarmonyHdcRunner,
  device: DeviceInfo,
  key: 'Enter' | 'Back',
): Promise<void> {
  if (key === 'Back') {
    await backHarmony(hdc, device);
    return;
  }
  await hdc.runShell(device, ['uitest', 'uiInput', 'keyEvent', KEYCODE_ENTER]);
}

export async function setHarmonyOrientation(
  _device: DeviceInfo,
  _orientation: DeviceRotation,
): Promise<void> {
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    'HarmonyOS orientation control is not available through the public HDC API.',
  );
}
