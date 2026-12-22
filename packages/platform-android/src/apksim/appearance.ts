import { parseAppearanceAction } from '@agent-device/contracts/settings';
import { Deadline, pollUntilSettled } from '@agent-device/host-kit/retry';
import { AppError, discloseDispatchAfterSteps } from '@agent-device/kernel/errors';
import type { Control } from './control.ts';

const REDRAW_TIMEOUT_MS = 2_000;
const REDRAW_POLL_MS = 25;

/**
 * `night` replies before the activity relaunches. APKSim clears the activity's idle flag before that
 * reply, so the first idle read after it describes the redrawn app.
 */
export async function setApksimAppearance(
  control: Control,
  signal: AbortSignal,
  state: string,
): Promise<{ message: string } | undefined> {
  const appearance = await resolveAppearance(control, signal, state);
  await control('night ' + (appearance === 'dark' ? 'yes' : 'no'), signal);
  // A probe that gets no answer must not outlast the redraw budget. AbortSignal.timeout ignores fake timers.
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), REDRAW_TIMEOUT_MS);
  const probeSignal = AbortSignal.any([signal, budget.signal]);
  try {
    const redraw = await pollUntilSettled({
      probe: async () => (await control('dumpsys activity activities', probeSignal)).toString(),
      settled: (activities) => /\bidle=true topResumed=true\b/.test(activities),
      intervalMs: REDRAW_POLL_MS,
      deadline: Deadline.fromTimeoutMs(REDRAW_TIMEOUT_MS),
      signal,
    });
    if (redraw.settled) return undefined;
  } catch (error) {
    if (!(budget.signal.aborted && !signal.aborted)) throw discloseDispatchAfterSteps(error, 1);
  } finally {
    clearTimeout(timer);
  }
  // A crash report can take longer than the redraw budget, so a slow redraw is reported only for
  // an app that still answers.
  await control('ping', signal).catch((error: unknown) => {
    throw discloseDispatchAfterSteps(error, 1);
  });
  return { message: 'Updated setting: appearance. The app has not finished redrawing.' };
}

async function resolveAppearance(control: Control, signal: AbortSignal, state: string) {
  const action = parseAppearanceAction(state);
  if (action !== 'toggle') return action;
  // `Night mode: yes|no|auto`. As on an Android device, toggle turns `auto` dark.
  const mode = /night mode:\s*(yes|no|auto)\b/i.exec((await control('night', signal)).toString());
  if (!mode) throw new AppError('COMMAND_FAILED', 'Invalid apksim night mode.');
  return mode[1]?.toLowerCase() === 'yes' ? 'light' : 'dark';
}
