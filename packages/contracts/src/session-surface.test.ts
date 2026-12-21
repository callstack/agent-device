import { expect, test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import {
  IOS_SESSION_SURFACES,
  MACOS_SESSION_SURFACES,
  SESSION_SURFACES,
  describeMacOsAppBackend,
  isIosNonAppSurface,
  isIosSessionSurface,
  isMacOsAppBackend,
  macOsHelperSurface,
  macOsSurfaceBackend,
  parseSessionSurface,
  readMacOsAppBackend,
  type MacOsAppBackend,
  type MacOsSessionSurface,
  type MacOsSurfaceBackend,
} from './session-surface.ts';

const EXPECTED_BACKENDS: Record<
  MacOsAppBackend,
  Record<MacOsSessionSurface, MacOsSurfaceBackend>
> = {
  xctest: {
    app: 'xctest',
    'frontmost-app': 'macos-helper',
    desktop: 'macos-helper',
    menubar: 'macos-helper',
  },
  native: {
    app: 'macos-helper',
    'frontmost-app': 'macos-helper',
    desktop: 'macos-helper',
    menubar: 'macos-helper',
  },
};

test.each(
  (['xctest', 'native'] as const).flatMap((appBackend) => [
    ...MACOS_SESSION_SURFACES.map(
      (surface) => [appBackend, surface, EXPECTED_BACKENDS[appBackend][surface]] as const,
    ),
    [appBackend, undefined, EXPECTED_BACKENDS[appBackend].app] as const,
  ]),
)(
  'with the %s app backend the macOS %s surface is served by %s',
  (appBackend, surface, backend) => {
    expect(macOsSurfaceBackend(surface, appBackend)).toBe(backend);
    expect(macOsHelperSurface(surface, appBackend)).toBe(
      backend === 'macos-helper' ? (surface ?? 'app') : undefined,
    );
  },
);

test('iOS surfaces include springboard/frontmost-app and macOS rejects springboard', () => {
  expect(SESSION_SURFACES).toContain('springboard');
  expect(parseSessionSurface('SpringBoard')).toBe('springboard');
  expect([...IOS_SESSION_SURFACES]).toEqual(['app', 'springboard', 'frontmost-app']);
  expect(SESSION_SURFACES.filter(isIosSessionSurface)).toEqual([
    'app',
    'frontmost-app',
    'springboard',
  ]);
  expect(SESSION_SURFACES.filter(isIosNonAppSurface)).toEqual(['frontmost-app', 'springboard']);
  expect(isIosNonAppSurface(undefined)).toBe(false);
  for (const backend of ['xctest', 'native'] as const) {
    expect(() => macOsSurfaceBackend('springboard', backend)).toThrow(
      expect.objectContaining({
        code: 'UNSUPPORTED_OPERATION',
        message: expect.stringMatching(/springboard/i),
      }),
    );
    expect(() => macOsHelperSurface('springboard', backend)).toThrow(AppError);
  }
});

test.each([
  [undefined, 'xctest'],
  ['', 'xctest'],
  ['native', 'native'],
  [' Native ', 'native'],
  ['xctest', 'xctest'],
] as const)('AGENT_DEVICE_MACOS_APP_BACKEND=%j selects %s', (raw, expected) => {
  for (const read of [readMacOsAppBackend, describeMacOsAppBackend]) {
    expect(
      read((name) => {
        expect(name).toBe('AGENT_DEVICE_MACOS_APP_BACKEND');
        return raw;
      }),
    ).toBe(expected);
  }
});

test('an unknown app backend is refused instead of falling back', () => {
  expect(() => readMacOsAppBackend(() => 'vision')).toThrow(/AGENT_DEVICE_MACOS_APP_BACKEND/);
});

test('a report reads an unknown app backend as none', () => {
  expect(describeMacOsAppBackend(() => 'vision')).toBeUndefined();
});

test('only a recorded backend name is a backend', () => {
  expect(['xctest', 'native', 'Native', '', undefined, 1].map(isMacOsAppBackend)).toEqual([
    true,
    true,
    false,
    false,
    false,
    false,
  ]);
});
