import type { DeviceInfo } from '@agent-device/kernel/device';
import type { Rect } from '@agent-device/kernel/snapshot';
import { resolveAndroidTouchProvider } from './adb-executor.ts';
import { runAndroidShell } from './adb.ts';
import {
  executeAndroidTouchHelperPlan,
  readAndroidTouchHelperViewportReading,
} from './touch-helper.ts';
import {
  validateAndroidGestureViewport,
  type AndroidGestureViewportReading,
} from './gesture-viewport.ts';
import { lowerAndroidTouchPlan, type AndroidTouchPlan } from './touch-plan-lowering.ts';
import type { AndroidHelperSessionOptions } from './snapshot-helper-types.ts';

export async function executeAndroidTouchPlan(
  device: DeviceInfo,
  plan: AndroidTouchPlan,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  const loweredPlan = lowerAndroidTouchPlan(plan);
  const provider = resolveAndroidTouchProvider(device);
  if (provider) {
    const providerPlan =
      loweredPlan.intent === 'longPress'
        ? {
            ...loweredPlan,
            viewport: validateAndroidGestureViewport(await provider.gestureViewport()),
          }
        : loweredPlan;
    const result = (await provider.touch(providerPlan)) ?? {};
    return { backend: 'provider-native-touch', ...result };
  }
  return await executeAndroidTouchHelperPlan(device, loweredPlan, signal);
}

export async function readAndroidGestureViewport(
  device: DeviceInfo,
  helper: AndroidHelperSessionOptions = {},
): Promise<Rect> {
  return (await readAndroidGestureViewportReading(device, helper)).viewport;
}

/**
 * The application viewport and the input method window's share of it, from one live window read.
 *
 * `scroll` needs both: a swipe planned against the unobstructed window lands on the keyboard when a
 * field is focused, and a frame cached by an earlier command predates the keyboard. A
 * provider-supplied viewport has no IME channel, so it reports no keyboard — which the clip rule
 * reads as "nothing to avoid" rather than as an occlusion.
 */
export async function readAndroidGestureViewportReading(
  device: DeviceInfo,
  helper: AndroidHelperSessionOptions = {},
): Promise<AndroidGestureViewportReading> {
  const provider = resolveAndroidTouchProvider(device);
  if (provider) {
    return { viewport: validateAndroidGestureViewport(await provider.gestureViewport()) };
  }
  return await readAndroidTouchHelperViewportReading(device, helper);
}

/** A `wm density` read answers in milliseconds; this bounds one that stalls. */
const DISPLAY_DENSITY_READ_TIMEOUT_MS = 5_000;

/**
 * Physical pixels per dp of the device's display, read now: by the live helper session when it can
 * answer, else by one `adb shell wm density` through the device's adb (local, or the provider's own
 * route when one is in scope). `undefined` when neither read answers.
 */
export async function readAndroidDisplayDensity(
  device: DeviceInfo,
  signal?: AbortSignal,
): Promise<number | undefined> {
  const { runAndroidAutomationHelper } = await import('./automation-helper.ts');
  const live = await runAndroidAutomationHelper(device, { action: 'density', signal });
  if (live !== undefined) return live;
  const result = await runAndroidShell(device, ['wm', 'density'], {
    allowFailure: true,
    timeoutMs: DISPLAY_DENSITY_READ_TIMEOUT_MS,
    signal,
  });
  return result.exitCode === 0 ? parseAndroidWmDensity(result.stdout) : undefined;
}

/**
 * Reads `adb shell wm density`. With an override set it prints `Override density:` beside
 * `Physical density:`, and the override is what apps lay out with, so it wins. Android defines one
 * dp as one pixel at 160 dpi.
 */
export function parseAndroidWmDensity(stdout: string): number | undefined {
  const line = /Override density:\s*(\d+)/.exec(stdout) ?? /Physical density:\s*(\d+)/.exec(stdout);
  const dpi = Number(line?.[1]);
  return Number.isFinite(dpi) && dpi > 0 ? dpi / 160 : undefined;
}
