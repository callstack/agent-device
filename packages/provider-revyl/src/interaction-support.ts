import {
  assertScreenshotCaptureSupport,
  defaultCaptureOnly,
} from '@agent-device/contracts/screenshot-runtime';
import type { ScreenshotRuntimeOptions } from '@agent-device/contracts/capture';
import type {
  GestureCommandInput,
  SinglePointerGesturePlan,
} from '@agent-device/contracts/gesture-plan-types';
import { PLATFORM_RUNTIME_REASONS } from '@agent-device/contracts/platform-runtime';
import {
  isSplitViewContactOrigin,
  isSplitViewSwipePreset,
  splitViewUnavailableError,
} from '@agent-device/contracts/scroll-gesture';
import { parsePermissionTarget, type SettingsMutation } from '@agent-device/contracts/settings';
import type { MobilePermissionTarget } from '@agent-device/contracts/settings-catalog';
import { AppError } from '@agent-device/kernel/errors';
import type { RevylPlatform } from './device.ts';

/**
 * The Maestro permission names `/set_permissions` takes. `contacts-limited` and `location-always`
 * have no Maestro name of their own, so they are absent and refused.
 */
const REVYL_PERMISSIONS = {
  all: 'all',
  camera: 'camera',
  microphone: 'microphone',
  photos: 'photos',
  contacts: 'contacts',
  notifications: 'notifications',
  calendar: 'calendar',
  location: 'location',
  'media-library': 'medialibrary',
  motion: 'motion',
  reminders: 'reminders',
  siri: 'siri',
} as const satisfies Partial<Record<MobilePermissionTarget, string>>;

export const revylCaptureCapabilities = defaultCaptureOnly(
  'Revyl captures through its provider endpoint',
);

export async function requireRevylInput(
  platform: RevylPlatform,
  input: SettingsMutation | GestureCommandInput | { screenshot: ScreenshotRuntimeOptions },
) {
  if ('screenshot' in input) {
    return assertScreenshotCaptureSupport(
      input.screenshot,
      revylCaptureCapabilities(input.screenshot),
    );
  }
  if ('intent' in input) return requireRevylGesture(input);
  if (input.setting === 'permission') revylPermission(input.permission, input.mode);
  if (input.setting === 'location')
    requireRevylLocation(platform, input.state, input.latitude, input.longitude);
}

export function requireRevylGesture(input: GestureCommandInput | SinglePointerGesturePlan) {
  const splitView =
    'topology' in input
      ? isSplitViewContactOrigin(input.contactOrigin)
      : input.intent === 'fling' && 'preset' in input && isSplitViewSwipePreset(input.preset);
  if (splitView) throw splitViewUnavailableError('Revyl does not support Split View');
}

export function requireRevylLocation(
  platform: RevylPlatform,
  state: string,
  latitude?: number | string,
  longitude?: number | string,
) {
  if (state === 'on' && platform === 'android' && latitude === undefined && longitude === undefined)
    return;
  if (latitude === undefined || longitude === undefined) {
    throw unsupported(
      'settings',
      `Revyl sets a location fix with set <lat> <lon>; it cannot switch location services ${state}.`,
    );
  }
}

export function revylPermission(name?: string, mode?: string) {
  const target = parsePermissionTarget(name);
  if (mode !== undefined)
    throw unsupported('settings', 'Revyl does not take a permission mode such as limited.');
  if (!Object.hasOwn(REVYL_PERMISSIONS, target))
    throw unsupported('settings', `Revyl has no permission named ${target}.`);
  return { target, permission: REVYL_PERMISSIONS[target as keyof typeof REVYL_PERMISSIONS] };
}

export function unsupported(command: string, message: string): AppError {
  return new AppError('UNSUPPORTED_OPERATION', message, {
    reason: PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
    command,
    hint: message,
  });
}
