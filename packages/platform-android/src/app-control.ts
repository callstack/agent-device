import { AppError } from '@agent-device/kernel/errors';
import type { AndroidAdbExecutor } from './adb-executor.ts';
import { runAdbShell } from './adb-executor.ts';
import { androidAdbResultError } from './adb-failure.ts';
import { androidActivityComponent } from './app-lifecycle.ts';
import { isAmStartError, parseAndroidLaunchComponent } from './app-parsers.ts';

const ANDROID_LAUNCHER_CATEGORY = 'android.intent.category.LAUNCHER';

export type AndroidOpenAppWithAdbOptions = {
  activity?: string;
  category?: string;
};

export async function forceStopAndroidAppWithAdb(
  adb: AndroidAdbExecutor,
  packageName: string,
): Promise<void> {
  await runAdbShell(adb, ['am', 'force-stop', packageName]);
}

async function resolveAndroidLaunchComponentWithAdb(
  adb: AndroidAdbExecutor,
  packageName: string,
  categories: string[] = [ANDROID_LAUNCHER_CATEGORY],
): Promise<string | null> {
  for (const category of categories) {
    const result = await runAdbShell(
      adb,
      [
        'cmd',
        'package',
        'resolve-activity',
        '--brief',
        '-a',
        'android.intent.action.MAIN',
        '-c',
        category,
        packageName,
      ],
      { allowFailure: true },
    );
    if (result.exitCode !== 0) continue;
    const component = parseAndroidLaunchComponent(result.stdout);
    if (component) return component;
  }
  return null;
}

export async function openAndroidAppWithAdb(
  adb: AndroidAdbExecutor,
  packageName: string,
  options: AndroidOpenAppWithAdbOptions = {},
): Promise<void> {
  const category = options.category ?? ANDROID_LAUNCHER_CATEGORY;
  if (options.activity !== undefined) {
    const result = await runAdbShell(adb, [
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.MAIN',
      '-c',
      category,
      '-n',
      androidActivityComponent(packageName, options.activity),
    ]);
    if (isAmStartError(result.stdout, result.stderr)) {
      throw androidAdbResultError(`Failed to launch ${packageName}`, result);
    }
    return;
  }

  const primary = await runAdbShell(
    adb,
    ['am', 'start', '-W', '-a', 'android.intent.action.MAIN', '-c', category, '-p', packageName],
    { allowFailure: true },
  );
  if (primary.exitCode === 0 && !isAmStartError(primary.stdout, primary.stderr)) {
    return;
  }

  const component = await resolveAndroidLaunchComponentWithAdb(adb, packageName, [category]);
  if (!component) {
    // exec-guard-allow: reachable at exit 0 (am start "succeeds" with an error
    // in its output); the trio is the primary attempt's context, not an exit wrap.
    throw new AppError(
      'COMMAND_FAILED',
      `Failed to resolve Android launch component for ${packageName}`,
      {
        stdout: primary.stdout,
        stderr: primary.stderr,
        exitCode: primary.exitCode,
      },
    );
  }
  const fallback = await runAdbShell(adb, [
    'am',
    'start',
    '-W',
    '-a',
    'android.intent.action.MAIN',
    '-c',
    category,
    '-n',
    component,
  ]);
  if (isAmStartError(fallback.stdout, fallback.stderr)) {
    throw androidAdbResultError(`Failed to launch ${packageName}`, fallback);
  }
}
