import {
  AppError,
  sessionAppRequiredDetails,
  summarizeCommandAttemptFailures,
  type CommandAttemptFailure,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { Deadline, pollUntilSettled } from '@agent-device/host-kit/retry';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { deviceShellArgv } from '@agent-device/kernel/device-shell';
import { requireLocationCoordinates } from '@agent-device/kernel/location-coordinates';
import {
  dndSettingPayload,
  parseAppearanceAction,
  parseSettingState,
  parseTextSizeCategory,
  resolveSettingsApp,
  textSizeSettingPayload,
  type DndSettingPayload,
  type ReadSettingResult,
  type SettingOptions,
  type TextSizeSettingPayload,
} from '@agent-device/contracts/settings';
import {
  TEXT_SIZE_CATEGORIES,
  type DndMode,
  type ReadableSetting,
  type SettingName,
} from '@agent-device/contracts/settings-catalog';
import { runAndroidAdb, runAndroidShell } from './adb.ts';
import { setAndroidAirplaneMode } from './settings-airplane.ts';
import {
  ANDROID_GLOBAL_TOGGLE_REASONS,
  setAndroidGlobalToggle,
  type AndroidGlobalToggle,
} from './settings-global-toggle.ts';
import { androidAdbResultError } from './adb-executor.ts';
import { resolveAndroidApp } from './app-deployment-resolution.ts';
import {
  parseAndroidPermissionRequest,
  requireAndroidPermissionUser,
  setAndroidPermission,
} from './settings-permission.ts';

/**
 * The `error.details.reason` an app-scoped `settings` change states when the name it was handed
 * resolves to nothing it can grant or revoke.
 */
const ANDROID_SETTINGS_APP_REASONS = {
  // The named app resolves to an intent such as `settings`, not to an installed package.
  appNotPackage: { reason: 'setting_app_not_package' },
} as const satisfies ReasonTable<'settings'>;

const ANDROID_TASK_REMOVAL_TIMEOUT_MS = 2_000;
const ANDROID_TASK_REMOVAL_POLL_MS = 50;

/** The settings {@link setAndroidSetting} applies over adb, wherever an owner runs it. */
export const ANDROID_SETTINGS = [
  'wifi',
  'bluetooth',
  'airplane',
  'mobile-data',
  'keep-awake',
  'location',
  'animations',
  'appearance',
  'text-size',
  'timezone',
  'locale',
  'fingerprint',
  'clear-app-state',
  'permission',
] as const satisfies readonly SettingName[];

export type AndroidSetting = (typeof ANDROID_SETTINGS)[number];

const ANDROID_ANIMATION_SCALE_SETTINGS = [
  'window_animation_scale',
  'transition_animation_scale',
  'animator_duration_scale',
] as const;

/**
 * The text-size ladder as Android `system font_scale` multipliers. The seven standard rungs are the
 * Dynamic Type body ratios against the default size (14/17 … 23/17); the five accessibility rungs
 * are Android's own range up to 3.2, the largest multiplier its tooling documents. Rungs must stay
 * strictly increasing, because a read names the nearest rung to whatever the device holds.
 */
const TEXT_SIZE_FONT_SCALES = {
  'extra-small': '0.82',
  small: '0.88',
  medium: '0.94',
  large: '1.0',
  'extra-large': '1.12',
  'extra-extra-large': '1.24',
  'extra-extra-extra-large': '1.35',
  'accessibility-medium': '1.5',
  'accessibility-large': '1.75',
  'accessibility-extra-large': '2.0',
  'accessibility-extra-extra-large': '2.5',
  'accessibility-extra-extra-extra-large': '3.2',
} as const satisfies Record<(typeof TEXT_SIZE_CATEGORIES)[number], string>;

/** The scale a device with no `font_scale` row holds: Android's own default, which is `large`. */
const DEFAULT_FONT_SCALE = TEXT_SIZE_FONT_SCALES.large;

// fallow-ignore-next-line complexity
export async function setAndroidSetting(
  device: DeviceInfo,
  setting: string,
  state: string,
  appPackage?: string,
  options?: SettingOptions,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | void> {
  const normalized = ANDROID_SETTINGS.find((name) => name === setting.toLowerCase());
  if (normalized === undefined)
    throw new AppError('INVALID_ARGS', `Unsupported setting: ${setting}`);
  switch (normalized) {
    case 'wifi': {
      const enabled = parseSettingState(state);
      await runAndroidShell(device, ['svc', 'wifi', enabled ? 'enable' : 'disable']);
      return;
    }
    case 'bluetooth': {
      const { setAndroidBluetooth } = await import('./settings-bluetooth.ts');
      return await setAndroidBluetooth(device, parseSettingState(state), signal);
    }
    case 'airplane': {
      return await setAndroidAirplaneMode(device, parseSettingState(state));
    }
    case 'mobile-data': {
      return await setAndroidGlobalToggle(
        device,
        MOBILE_DATA_TOGGLE,
        parseSettingState(state),
        signal,
      );
    }
    case 'keep-awake': {
      return await setAndroidGlobalToggle(
        device,
        KEEP_AWAKE_TOGGLE,
        parseSettingState(state),
        signal,
      );
    }
    case 'location': {
      if (state.toLowerCase() === 'set') {
        if (device.kind !== 'emulator') {
          throw new AppError(
            'UNSUPPORTED_OPERATION',
            'Android precise location coordinates are supported only on emulators.',
            {
              deviceId: device.id,
              hint: 'Use an Android emulator for adb emu geo fix, or configure location through device/provider tooling.',
            },
          );
        }
        const { latitude, longitude } = requireLocationCoordinates(options);
        await runAndroidAdb(device, ['emu', 'geo', 'fix', String(longitude), String(latitude)]);
        return { latitude, longitude };
      }
      const enabled = parseSettingState(state);
      const mode = enabled ? '3' : '0';
      await runAndroidShell(device, ['settings', 'put', 'secure', 'location_mode', mode]);
      return;
    }
    case 'animations': {
      const enabled = parseSettingState(state);
      const scale = enabled ? '1' : '0';
      for (const key of ANDROID_ANIMATION_SCALE_SETTINGS) {
        await runAndroidShell(device, ['settings', 'put', 'global', key, scale]);
      }
      return { scale, keys: [...ANDROID_ANIMATION_SCALE_SETTINGS] };
    }
    case 'appearance': {
      const target = await resolveAndroidAppearanceTarget(device, state);
      await runAndroidShell(device, ['cmd', 'uimode', 'night', target === 'dark' ? 'yes' : 'no']);
      return;
    }
    case 'clear-app-state': {
      if (state.toLowerCase() !== 'clear') {
        throw new AppError('INVALID_ARGS', 'settings clear-app-state only supports clear.');
      }
      if (!appPackage) {
        throw new AppError(
          'INVALID_ARGS',
          'settings clear-app-state requires an app id or an active app session.',
          sessionAppRequiredDetails(),
        );
      }
      const packageName = await resolveAndroidSettingsPackage(
        device,
        normalized,
        appPackage,
        undefined,
        signal,
      );
      await stopAndroidAppAndAwaitTaskRemoval(device, packageName, signal);
      const result = await runAndroidShell(device, ['pm', 'clear', packageName], {
        allowFailure: true,
        signal,
      });
      if (result.exitCode !== 0 || !/\bSuccess\b/i.test(result.stdout)) {
        // exec-guard-allow: pm clear can exit 0 without printing Success; the
        // guard also covers that non-exit failure mode.
        throw new AppError(
          'COMMAND_FAILED',
          `Failed to clear Android app data for ${packageName}`,
          {
            package: packageName,
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.exitCode,
          },
        );
      }
      return { package: packageName, cleared: true };
    }
    case 'fingerprint': {
      const action = parseAndroidFingerprintAction(state);
      await runAndroidFingerprintCommand(device, action);
      return;
    }
    case 'permission': {
      if (!appPackage) {
        throw new AppError(
          'INVALID_ARGS',
          'permission setting requires an active app in session',
          sessionAppRequiredDetails(),
        );
      }
      const request = parseAndroidPermissionRequest(state, options);
      const userId = await requireAndroidPermissionUser(device);
      return await setAndroidPermission(
        device,
        await resolveAndroidSettingsPackage(device, normalized, appPackage, userId),
        request,
        userId,
      );
    }
    case 'text-size': {
      return await setAndroidTextSize(device, state);
    }
    case 'timezone': {
      const { setAndroidTimeZone } = await import('./settings-timezone.ts');
      return await setAndroidTimeZone(device, state);
    }
    case 'locale': {
      const { setAndroidLocale } = await import('./settings-locale.ts');
      return await setAndroidLocale(device, state, signal);
    }
    default:
      return normalized satisfies never;
  }
}

/** The installed package an app-scoped setting lands on, by package or app name. */
async function resolveAndroidSettingsPackage(
  device: DeviceInfo,
  setting: string,
  app: string,
  userId?: number,
  signal?: AbortSignal,
): Promise<string> {
  const resolved = await resolveSettingsApp(app, (target) =>
    resolveAndroidApp(device, target, { installedOnly: true, userId, signal }),
  );
  if (resolved.type === 'intent') {
    throw new AppError(
      'INVALID_ARGS',
      `settings ${setting} requires a package name, not an intent.`,
      {
        reason: ANDROID_SETTINGS_APP_REASONS.appNotPackage.reason,
        dispatched: 'no',
        app,
        hint: 'Run apps --all for the exact package name, then retry with it in --app.',
      },
    );
  }
  return resolved.value;
}

// Settings.Global.ZEN_MODE_* differ from NotificationManager.INTERRUPTION_FILTER_*.
const ZEN_MODE_ROWS = new Map<string, DndMode>([
  ['0', 'off'],
  ['1', 'priority'],
  ['2', 'no-interruptions'],
  ['3', 'alarms'],
]);

async function readAndroidDndMode(device: DeviceInfo): Promise<DndSettingPayload> {
  const result = await runAndroidShell(device, ['settings', 'get', 'global', 'zen_mode']);
  const platformValue = result.stdout.trim();
  if (platformValue === '') {
    throw new AppError('COMMAND_FAILED', 'Android reported an unusable zen_mode value: (empty)', {
      deviceId: device.id,
      hint: 'Run `adb shell settings get global zen_mode` to see what the device holds.',
    });
  }
  return dndSettingPayload(ZEN_MODE_ROWS.get(platformValue) ?? 'unknown', platformValue);
}

async function setAndroidTextSize(
  device: DeviceInfo,
  state: string,
): Promise<TextSizeSettingPayload> {
  const category = parseTextSizeCategory(state);
  const fontScale = TEXT_SIZE_FONT_SCALES[category];
  await runAndroidShell(device, ['settings', 'put', 'system', 'font_scale', fontScale]);
  return textSizeSettingPayload(category, fontScale);
}

/** Exhaustive over the readable settings, so a new one is a compile error here. */
const ANDROID_READABLE_SETTINGS = {
  'text-size': readAndroidTextSize,
  dnd: readAndroidDndMode,
} as const satisfies Record<ReadableSetting, (device: DeviceInfo) => Promise<ReadSettingResult>>;

/**
 * Answers `settings <setting>` with the value the Android target holds. The return type is the
 * union of the readable payloads; a caller that asked for one setting narrows on its discriminant.
 */
export async function readAndroidSetting(
  device: DeviceInfo,
  setting: ReadableSetting,
): Promise<ReadSettingResult> {
  return await ANDROID_READABLE_SETTINGS[setting](device);
}

/**
 * Reads `font_scale` back as a ladder rung. A multiplier that is not one this module writes — an OEM
 * default, or a value someone set by hand — still has a nearest rung, and the payload keeps the
 * exact multiplier beside it so the normalization stays auditable rather than looking like a match.
 */
async function readAndroidTextSize(device: DeviceInfo): Promise<TextSizeSettingPayload> {
  const result = await runAndroidShell(device, ['settings', 'get', 'system', 'font_scale']);
  const reported = result.stdout.trim();
  // `null` is the sentinel `settings get` prints for a row that was never written, and the only
  // answer that means "the device holds its default". Empty output is a read that saw nothing, and
  // inventing a multiplier for it would report a size the device was never asked to hold.
  const fontScale = reported === 'null' ? DEFAULT_FONT_SCALE : reported;
  // A strict decimal, not `parseFloat`'s longest numeric prefix: a device answering `1.2-beta` or
  // `12 apples` has a value this ladder cannot order, and reporting it as a rung would hide that.
  const scale = /^(\d+(\.\d+)?)$/.test(fontScale) ? Number(fontScale) : Number.NaN;
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new AppError(
      'COMMAND_FAILED',
      `Android reported an unusable font scale: ${reported || '(empty)'}`,
      {
        deviceId: device.id,
        fontScale: reported,
        hint: 'Run `adb shell settings get system font_scale` to see what the device holds.',
      },
    );
  }
  return textSizeSettingPayload(nearestTextSizeCategory(scale), fontScale);
}

function nearestTextSizeCategory(scale: number): (typeof TEXT_SIZE_CATEGORIES)[number] {
  let nearest: (typeof TEXT_SIZE_CATEGORIES)[number] = TEXT_SIZE_CATEGORIES[0];
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const category of TEXT_SIZE_CATEGORIES) {
    const distance = Math.abs(Number.parseFloat(TEXT_SIZE_FONT_SCALES[category]) - scale);
    if (distance >= nearestDistance) continue;
    nearest = category;
    nearestDistance = distance;
  }
  return nearest;
}

/**
 * Reads back only the global `mobile_data` row, where a single-SIM device stores the switch. A
 * multi-SIM device keeps it per subscription; that read-back is uncovered until a dual-SIM run shows
 * which row to read.
 */
/** Keep-awake rides `svc power stayon true|false`; the row is the stay-on mask itself. */
const KEEP_AWAKE_TOGGLE: AndroidGlobalToggle<'keepAwake'> = {
  service: 'power',
  writeArgs: (enabled) => ['stayon', enabled ? 'true' : 'false'],
  row: 'stay_on_while_plugged_in',
  label: 'keep-awake',
  stateKey: 'keepAwake',
  parseRow: (storedValue) => {
    if (storedValue === '0') return 'disabled';
    if (/^[1-9][0-9]*$/.test(storedValue)) return 'enabled';
    return undefined;
  },
  notAppliedReason: ANDROID_GLOBAL_TOGGLE_REASONS.keepAwakeNotApplied.reason,
  unreadableReason: ANDROID_GLOBAL_TOGGLE_REASONS.keepAwakeUnreadable.reason,
  sampleIntervalMs: 100,
  hint: 'Check the stay-on mask with: adb shell settings get global stay_on_while_plugged_in',
};

const MOBILE_DATA_TOGGLE: AndroidGlobalToggle<'mobileData'> = {
  service: 'data',
  row: 'mobile_data',
  label: 'mobile data',
  stateKey: 'mobileData',
  parseRow: (storedValue) => {
    if (storedValue === '1') return 'enabled';
    if (storedValue === '0') return 'disabled';
    return undefined;
  },
  notAppliedReason: ANDROID_GLOBAL_TOGGLE_REASONS.mobileDataNotApplied.reason,
  unreadableReason: ANDROID_GLOBAL_TOGGLE_REASONS.mobileDataUnreadable.reason,
  sampleIntervalMs: 100,
  hint: 'Run `adb shell settings get global mobile_data` to see what the device holds. A target without an active SIM, or with more than one, can accept svc data without changing that row.',
};

type AndroidFingerprintAction = 'match' | 'nonmatch';

function parseAndroidFingerprintAction(state: string): AndroidFingerprintAction {
  const normalized = state.trim().toLowerCase();
  if (normalized === 'match') return 'match';
  if (normalized === 'nonmatch') return 'nonmatch';
  throw new AppError('INVALID_ARGS', `Invalid fingerprint state: ${state}. Use match|nonmatch.`);
}

async function runAndroidFingerprintCommand(
  device: DeviceInfo,
  action: AndroidFingerprintAction,
): Promise<void> {
  const attempts = androidFingerprintCommandAttempts(device, action);
  const failures: CommandAttemptFailure[] = [];

  for (const args of attempts) {
    const result = await runAndroidAdb(device, args, { allowFailure: true });
    if (result.exitCode === 0) return;
    failures.push({
      args,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
    });
  }

  const attemptsPayload = summarizeCommandAttemptFailures(failures);
  const capabilityMissing =
    failures.length > 0 &&
    failures.every((failure) =>
      isAndroidFingerprintCapabilityMissing(failure.stdout, failure.stderr),
    );
  if (capabilityMissing) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'Android fingerprint simulation is not supported on this target/runtime.',
      {
        deviceId: device.id,
        action,
        hint: 'Use an Android emulator with biometric support, or a device/runtime that exposes cmd fingerprint.',
        attempts: attemptsPayload,
      },
    );
  }
  throw new AppError('COMMAND_FAILED', 'Failed to simulate Android fingerprint.', {
    deviceId: device.id,
    action,
    attempts: attemptsPayload,
  });
}

function androidFingerprintCommandAttempts(
  device: DeviceInfo,
  action: AndroidFingerprintAction,
): (readonly string[])[] {
  const fingerprintId = action === 'match' ? '1' : '9999';
  const attempts: (readonly string[])[] = [
    deviceShellArgv('adb', 'shell', ['cmd', 'fingerprint', 'touch', fingerprintId]),
    deviceShellArgv('adb', 'shell', ['cmd', 'fingerprint', 'finger', fingerprintId]),
  ];
  if (device.kind === 'emulator') {
    attempts.push(['emu', 'finger', 'touch', fingerprintId]);
  }
  return attempts;
}

function isAndroidFingerprintCapabilityMissing(stdout: string, stderr: string): boolean {
  const text = `${stdout}\n${stderr}`.toLowerCase();
  return (
    text.includes('unknown command') ||
    text.includes("can't find service: fingerprint") ||
    text.includes('service fingerprint was not found') ||
    text.includes('fingerprint cmd unavailable') ||
    text.includes('emu command is not supported') ||
    text.includes('emulator console is not running') ||
    (text.includes('fingerprint') && text.includes('not found'))
  );
}

async function resolveAndroidAppearanceTarget(
  device: DeviceInfo,
  state: string,
): Promise<'light' | 'dark'> {
  const action = parseAppearanceAction(state);
  if (action !== 'toggle') return action;

  const currentResult = await runAndroidShell(device, ['cmd', 'uimode', 'night'], {
    allowFailure: true,
  });
  if (currentResult.exitCode !== 0) {
    throw androidAdbResultError('Failed to read current Android appearance', currentResult);
  }
  const current = parseAndroidAppearance(currentResult.stdout, currentResult.stderr);
  if (!current) {
    throw new AppError(
      'COMMAND_FAILED',
      'Unable to determine current Android appearance for toggle',
      {
        stdout: currentResult.stdout,
        stderr: currentResult.stderr,
      },
    );
  }
  if (current === 'auto') return 'dark';
  return current === 'dark' ? 'light' : 'dark';
}

function parseAndroidAppearance(stdout: string, stderr: string): 'light' | 'dark' | 'auto' | null {
  const match = /night mode:\s*(yes|no|auto)\b/i.exec(`${stdout}\n${stderr}`);
  if (!match) return null;
  const value = match[1]?.toLowerCase();
  if (value === 'yes') return 'dark';
  if (value === 'no') return 'light';
  if (value === 'auto') return 'auto';
  return null;
}

/**
 * Force-stops the app and waits until Android has dropped the task it had on screen. `pm clear` on
 * a task that is still closing makes Android kill the package's processes a second later, and that
 * kill also hits an app opened in the meantime.
 */
async function stopAndroidAppAndAwaitTaskRemoval(
  device: DeviceInfo,
  packageName: string,
  signal?: AbortSignal,
): Promise<void> {
  const visible = (await readAndroidTasks(device, signal)).filter(
    // A task that shows another app's activity outlives the force-stop.
    (task) => task.visible && task.topPackage === packageName,
  );
  await runAndroidShell(device, ['am', 'force-stop', packageName], { allowFailure: true, signal });
  if (visible.length === 0) return;
  const closing = new Set(visible.map((task) => task.id));
  await pollUntilSettled({
    probe: () => readAndroidTasks(device, signal),
    settled: (tasks) => !tasks.some((task) => closing.has(task.id)),
    deadline: Deadline.fromTimeoutMs(ANDROID_TASK_REMOVAL_TIMEOUT_MS),
    intervalMs: ANDROID_TASK_REMOVAL_POLL_MS,
    signal,
  });
}

async function readAndroidTasks(
  device: DeviceInfo,
  signal?: AbortSignal,
): Promise<{ id: string; visible: boolean; topPackage: string | undefined }[]> {
  const { stdout } = await runAndroidShell(device, ['am', 'stack', 'list'], {
    allowFailure: true,
    signal,
  });
  return stdout.split('\n').flatMap((line) => {
    const id = /^\s*taskId=(\d+):/.exec(line)?.[1];
    if (!id) return [];
    return {
      id,
      visible: /\bvisible=true\b/.test(line),
      topPackage: /\btopActivity=ComponentInfo\{([^/}]+)\//.exec(line)?.[1],
    };
  });
}
