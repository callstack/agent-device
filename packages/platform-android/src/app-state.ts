import type { AppStateRuntimeResult } from '@agent-device/contracts/app-state-runtime';
import { deviceShellArgv, type ShellWord } from '@agent-device/kernel/device-shell';
import {
  ANDROID_RESUMED_ACTIVITY_DUMPS,
  ANDROID_WINDOW_FOCUS_DUMPS,
  parseAndroidComponent,
  parseAndroidFocusSegment,
} from './app-parsers.ts';

export type AndroidCommandExecutor = (
  args: readonly string[],
  options: { allowFailure: boolean },
) => Promise<{ exitCode: number; stdout?: string; stderr?: string }>;

export async function readAndroidAppStateWithExecutor(
  run: AndroidCommandExecutor,
  signal?: AbortSignal,
): Promise<AppStateRuntimeResult> {
  const windowFocus = await readAndroidFocusWithExecutor(run, ANDROID_WINDOW_FOCUS_DUMPS, signal);
  if (windowFocus) return windowFocus;

  const activityFocus = await readAndroidFocusWithExecutor(
    run,
    ANDROID_RESUMED_ACTIVITY_DUMPS,
    signal,
  );
  if (activityFocus) return activityFocus;
  return {};
}

async function readAndroidFocusWithExecutor(
  run: AndroidCommandExecutor,
  commands: readonly (readonly ShellWord[])[],
  signal?: AbortSignal,
): Promise<AppStateRuntimeResult | null> {
  for (const words of commands) {
    signal?.throwIfAborted();
    const result = await run(deviceShellArgv('adb', 'shell', words), { allowFailure: true });
    signal?.throwIfAborted();
    const parsed = parseAndroidForegroundApp(result.stdout ?? '');
    if (parsed) return parsed;
  }
  return null;
}

export function parseAndroidForegroundApp(text: string): AppStateRuntimeResult | null {
  return parseAndroidFocusSegment(text, parseAndroidComponent);
}
