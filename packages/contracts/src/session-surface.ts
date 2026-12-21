import type { SnapshotBackend } from '@agent-device/contracts/snapshot-model';
import { AppError } from '@agent-device/kernel/errors';
import { defineStringEnum } from './string-enum.ts';

export const SESSION_SURFACES = [
  'app',
  'frontmost-app',
  'springboard',
  'desktop',
  'menubar',
] as const;
export type SessionSurface = (typeof SESSION_SURFACES)[number];
const SESSION_SURFACE_ENUM = defineStringEnum(SESSION_SURFACES, {
  normalize: (raw) => raw.trim().toLowerCase(),
  message: (value) => `Invalid surface: ${value}. Use ${SESSION_SURFACES.join('|')}.`,
});

export const IOS_SESSION_SURFACES = ['app', 'springboard', 'frontmost-app'] as const;
export type IosSessionSurface = (typeof IOS_SESSION_SURFACES)[number];
const IOS_SESSION_SURFACE_SET = new Set<string>(IOS_SESSION_SURFACES);

export function isIosSessionSurface(value: unknown): value is IosSessionSurface {
  return typeof value === 'string' && IOS_SESSION_SURFACE_SET.has(value);
}

/** An iOS session surface that targets SpringBoard or the frontmost app/overlay without launching an app. */
export function isIosNonAppSurface(
  surface: SessionSurface | undefined,
): surface is Exclude<IosSessionSurface, 'app'> {
  return surface === 'springboard' || surface === 'frontmost-app';
}

export const MACOS_SESSION_SURFACES = ['app', 'frontmost-app', 'desktop', 'menubar'] as const;
export type MacOsSessionSurface = (typeof MACOS_SESSION_SURFACES)[number];

export function parseSessionSurface(value: string | undefined): SessionSurface {
  return SESSION_SURFACE_ENUM.parse(value);
}

/** The backend that serves every operation on a macOS surface. */
export type MacOsSurfaceBackend = Extract<SnapshotBackend, 'xctest' | 'macos-helper'>;

/**
 * Which backend drives a macOS app session. `xctest` is the runner under XCTest Automation Mode;
 * `native` drives the app through the macOS helper's accessibility actions and process-targeted
 * events, so the app can stay in the background and the user keeps the pointer.
 */
const MACOS_APP_BACKENDS = ['xctest', 'native'] as const;
export type MacOsAppBackend = (typeof MACOS_APP_BACKENDS)[number];
const MACOS_APP_BACKEND_ENV = 'AGENT_DEVICE_MACOS_APP_BACKEND';
const normalizeMacOsAppBackend = (raw: string) => raw.trim().toLowerCase();
const MACOS_APP_BACKEND_ENUM = defineStringEnum(MACOS_APP_BACKENDS, {
  normalize: normalizeMacOsAppBackend,
  message: (value) =>
    `Invalid ${MACOS_APP_BACKEND_ENV}: ${value}. Use ${MACOS_APP_BACKENDS.join('|')}.`,
});

/** The host's app-session backend; unset selects `xctest`. */
export function readMacOsAppBackend(
  readEnvironment: (name: string) => string | undefined,
): MacOsAppBackend {
  const raw = readEnvironment(MACOS_APP_BACKEND_ENV);
  return raw === undefined || raw.trim() === '' ? 'xctest' : MACOS_APP_BACKEND_ENUM.parse(raw);
}

/**
 * `readMacOsAppBackend` for a report that must not fail: an invalid value answers `undefined`
 * instead of the refusal a macOS session gets.
 */
export function describeMacOsAppBackend(
  readEnvironment: (name: string) => string | undefined,
): MacOsAppBackend | undefined {
  const raw = readEnvironment(MACOS_APP_BACKEND_ENV);
  if (raw === undefined || raw.trim() === '') return 'xctest';
  const normalized = normalizeMacOsAppBackend(raw);
  return MACOS_APP_BACKEND_ENUM.is(normalized) ? normalized : undefined;
}

export function isMacOsAppBackend(value: unknown): value is MacOsAppBackend {
  return MACOS_APP_BACKEND_ENUM.is(value);
}

const MACOS_HELPER_SURFACE_BACKENDS = {
  'frontmost-app': 'macos-helper',
  desktop: 'macos-helper',
  menubar: 'macos-helper',
} as const satisfies Record<Exclude<MacOsSessionSurface, 'app'>, MacOsSurfaceBackend>;

/** An absent surface is an app session, the reading every route already gives it. */
export function macOsSurfaceBackend(
  surface: SessionSurface | undefined,
  appBackend: MacOsAppBackend,
): MacOsSurfaceBackend {
  const resolved = surface ?? 'app';
  if (resolved === 'app') return appBackend === 'native' ? 'macos-helper' : 'xctest';
  if (resolved === 'springboard') {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'macOS does not support --surface springboard. Use app, frontmost-app, desktop, or menubar.',
      { surface: resolved },
    );
  }
  return MACOS_HELPER_SURFACE_BACKENDS[resolved];
}

declare const helperSurface: unique symbol;
/** A surface the owner routed to the macOS helper; only `macOsHelperSurface` produces one. */
export type MacOsHelperSurface = SessionSurface & { readonly [helperSurface]: true };

export function macOsHelperSurface(
  surface: SessionSurface | undefined,
  appBackend: MacOsAppBackend,
): MacOsHelperSurface | undefined {
  const resolved = surface ?? 'app';
  return macOsSurfaceBackend(resolved, appBackend) === 'macos-helper'
    ? (resolved as MacOsHelperSurface)
    : undefined;
}
