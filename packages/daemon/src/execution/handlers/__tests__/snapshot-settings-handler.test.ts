import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { test, expect, vi, afterEach, beforeEach } from 'vitest';
import { legacyDispatchCapture } from '../../../__tests__/support/legacy-snapshot-capture-fixture.ts';
import { handleSnapshotCommands as handleProductionSnapshotCommands } from '../../../sessions/handlers/snapshot.ts';
import { providerDeviceAdmissionFixture } from '../../../__tests__/support/provider-device-admission-fixture.ts';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';

// The daemon reads provider ownership through its own typed admission seam; these suites
// install the seam over runtime fakes, the way root composition installs the real one.
const providerAdmission = providerDeviceAdmissionFixture();
import { platformResourceCleanupFixture } from '../../../__tests__/support/platform-resource-cleanup-fixture.ts';
import {
  fixtureSettingsMutations,
  fixtureSettingsReads,
  resetSnapshotRuntimeFixture,
  snapshotRuntimeFixture,
} from '../../../__tests__/support/snapshot-runtime-fixture.ts';
import {
  androidDevice,
  iosSimulatorDevice,
  macOsDevice,
  makeSession,
  makeSessionStore,
  snapshotRequest,
  tvOsSimulatorDevice,
} from '../../../__tests__/support/handlers/snapshot-handler.fixtures.ts';
import { activateCompleteRefFrame, refFrameState } from '../../../core/ref-frame.ts';
import { PRE_DISPATCH_REFUSAL_REASONS } from '@agent-device/kernel/errors';
import { settingsRuntimeOperationFacts } from '@agent-device/contracts/settings-runtime';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type { SessionState } from '../../../core/session-state.ts';

vi.mock('../../../core/snapshot-interactor-capture.ts', async () => {
  const fixture = await import('../../../__tests__/support/legacy-snapshot-capture-fixture.ts');
  return { captureSnapshotWithInteractor: fixture.captureSnapshotThroughLegacyDispatchFixture };
});
vi.mock('@agent-device/platform-apple/runner/operations', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/platform-apple/runner/operations')>();
  return { ...actual, runAppleRunnerCommand: vi.fn(async () => ({})) };
});

// The real implementation shells out to simctl to probe for a hint-worthy
// unambiguous environment; that live-probe logic is covered by
// ios-app-session-hint.test.ts. Stubbed here so this suite stays hermetic and
// fast — defaults to "no enrichment", matching the current-behavior fallback.
vi.mock('../../../core/ios-app-session-hint.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../core/ios-app-session-hint.ts')>()),
  buildIosOpenCommandHint: vi.fn(async () => undefined),
}));

import { runAppleRunnerCommand } from '@agent-device/platform-apple/runner/operations';
import { buildIosOpenCommandHint } from '../../../core/ios-app-session-hint.ts';

const mockRunnerCommand = vi.mocked(runAppleRunnerCommand);
const mockBuildIosOpenCommandHint = vi.mocked(buildIosOpenCommandHint);

function handleSnapshotCommands(
  params: Parameters<typeof handleProductionSnapshotCommands>[0],
): ReturnType<typeof handleProductionSnapshotCommands> {
  const runtime = snapshotRuntimeFixture(params.req.meta?.requestId);
  return handleProductionSnapshotCommands({
    ...params,
    inspectFacts: params.inspectFacts ?? runtime.inspectFacts,
    bindDevice: params.bindDevice ?? runtime.bindDevice,
    platformResourceCleanup: params.platformResourceCleanup ?? platformResourceCleanupFixture(),
  });
}

afterEach(() => {
  providerAdmission.setActive([]);
});

beforeEach(() => {
  resetSnapshotRuntimeFixture();
  legacyDispatchCapture.mockReset();
  legacyDispatchCapture.mockResolvedValue({});
  mockRunnerCommand.mockReset();
  mockRunnerCommand.mockResolvedValue({});
  mockBuildIosOpenCommandHint.mockReset();
  mockBuildIosOpenCommandHint.mockResolvedValue(undefined);
});

test('settings rejects unsupported iOS physical devices', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-device';
  sessionStore.publish(
    sessionName,
    makeSession(sessionName, {
      platform: 'apple',
      id: 'ios-device-1',
      name: 'My iPhone',
      kind: 'device',
      booted: true,
    }),
  );

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', { positionals: ['wifi', 'on'] }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response).toBeTruthy();
  expect(response?.ok).toBe(false);
  if (response && !response.ok) {
    expect(response.error.code).toBe('UNSUPPORTED_OPERATION');
    expect(response.error.message).toBe('settings wifi is not supported on this device');
  }
});

test('settings clear-app-state dispatches explicit app id without an active app session', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-clear-state';
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['clear-app-state', 'org.reactnavigation.playground'],
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(true);
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({
    setting: 'clear-app-state',
    state: 'clear',
    appBundleId: 'org.reactnavigation.playground',
  });
});

test('settings clear-app-state rejects missing app id when no app session is bound', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-clear-state-missing-app';
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', { positionals: ['clear-app-state'] }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(false);
  if (response?.ok === false) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.message).toMatch(/requires an app id/i);
    expect(response.error.details?.reason).toBe(
      PRE_DISPATCH_REFUSAL_REASONS.sessionAppRequired.reason,
    );
    expect(response.error.details?.dispatched).toBe('no');
  }
  expect(fixtureSettingsMutations).toHaveLength(0);
});

test('settings reset-keychain dispatches without an app id or active app session', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-reset-keychain';
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['reset-keychain', 'clear'],
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(true);
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({
    setting: 'reset-keychain',
    state: 'clear',
  });
});

test('settings reset-keychain rejects an extra app argument instead of dropping it', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-reset-keychain-extra-arg';
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['reset-keychain', 'clear', 'com.example.app'],
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(false);
  if (response?.ok === false) {
    expect(response.error.code).toBe('INVALID_ARGS');
  }
  expect(fixtureSettingsMutations).toHaveLength(0);
});

test('settings text-size reads the category the owner holds without mutating anything', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-text-size-read';
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', { positionals: ['text-size'] }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(true);
  expect(response?.ok && response.data).toMatchObject({
    setting: 'text-size',
    category: 'extra-extra-large',
    platformValue: 'extra-extra-large',
    message: 'Text size is extra-extra-large',
  });
  expect(fixtureSettingsReads).toMatchObject([{ setting: 'text-size' }]);
  expect(fixtureSettingsMutations).toHaveLength(0);
});

test('settings bluetooth on an iOS simulator is refused at admission, before dispatch', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-bluetooth';
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', { positionals: ['bluetooth', 'on'] }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(false);
  if (response && !response.ok) {
    expect(response.error.code).toBe('UNSUPPORTED_OPERATION');
    expect(response.error.message).toBe('settings bluetooth is not supported on this device');
    expect(response.error.details?.reason).toBe('unsupported-platform-leaf');
  }
  expect(fixtureSettingsMutations).toHaveLength(0);
});

test('settings on the macOS host refuses a setting it does not serve, read and write alike', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'macos-settings';
  const session = makeSession(sessionName, macOsDevice);
  activateCompleteRefFrame(session);
  sessionStore.publish(sessionName, session);

  for (const positionals of [['text-size'], ['text-size', 'large'], ['wifi', 'on']]) {
    const response = await handleSnapshotCommands({
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: snapshotRequest(sessionName, 'settings', { positionals }),
      sessionName,
      logPath: '/tmp/daemon.log',
      sessionStore,
    });
    expect(response?.ok).toBe(false);
    if (response && !response.ok) {
      expect(response.error.code).toBe('UNSUPPORTED_OPERATION');
      expect(response.error.message).toBe(
        `settings ${positionals[0]} is not supported on this device`,
      );
      expect(response.error.details?.reason).toBe('unsupported-platform-leaf');
    }
  }
  expect(refFrameState(session)).toBe('active');
  expect(fixtureSettingsReads).toHaveLength(0);
  expect(fixtureSettingsMutations).toHaveLength(0);
});

test('settings text-size applies a ladder category through the write leg', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-text-size-write';
  const session = makeSession(sessionName, iosSimulatorDevice);
  activateCompleteRefFrame(session);
  sessionStore.publish(sessionName, session);

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['text-size', 'accessibility-extra-large'],
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(true);
  expect(response?.ok && response.data).toMatchObject({
    setting: 'text-size',
    state: 'accessibility-extra-large',
    message: 'Text size set to accessibility-extra-large',
  });
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({
    setting: 'text-size',
    state: 'accessibility-extra-large',
  });
  expect(fixtureSettingsReads).toHaveLength(0);
  // ADR 0014: the admitted mutation leg expires the frame it is about to invalidate.
  expect(refFrameState(session)).toBe('expired');
});

test('settings text-size refuses an Apple leaf with no content size before it expires the frame', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'tvos-text-size';
  const session = makeSession(sessionName, tvOsSimulatorDevice);
  activateCompleteRefFrame(session);
  sessionStore.publish(sessionName, session);

  for (const positionals of [['text-size'], ['text-size', 'large']]) {
    const response = await handleSnapshotCommands({
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: snapshotRequest(sessionName, 'settings', { positionals }),
      sessionName,
      logPath: '/tmp/daemon.log',
      sessionStore,
    });
    expect(response?.ok).toBe(false);
    if (response && !response.ok) {
      expect(response.error.code).toBe('UNSUPPORTED_OPERATION');
      expect(response.error.message).toBe('settings text-size is not supported on this device');
    }
  }
  // Admission refuses before the write leg binds, so the frame survives.
  expect(refFrameState(session)).toBe('active');
  expect(fixtureSettingsReads).toHaveLength(0);
  expect(fixtureSettingsMutations).toHaveLength(0);
});

test('settings text-size refuses an off-ladder category with the whole ladder', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-text-size-invalid';
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', { positionals: ['text-size', 'gigantic'] }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(false);
  if (response && !response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.message).toMatch(/Invalid text-size state: gigantic/);
    expect(response.error.message).toMatch(/extra-small\|small\|medium\|large/);
    expect(response.error.message).toMatch(/accessibility-extra-extra-extra-large/);
  }
  // `simctl ui <device> content_size <bogus>` answers "Invalid argument" with exit 0, so a category
  // this gate let through would have been reported back as a change that changed nothing.
  expect(fixtureSettingsMutations).toHaveLength(0);
  expect(fixtureSettingsReads).toHaveLength(0);
});

test('settings usage hint documents canonical faceid states', async () => {
  const sessionStore = makeSessionStore();
  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest('default', 'settings'),
    sessionName: 'default',
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response).toBeTruthy();
  expect(response?.ok).toBe(false);
  if (response && !response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.message).toMatch(/appearance <light\|dark\|toggle>/);
    expect(response.error.message).toMatch(/match\|nonmatch\|enroll\|unenroll/);
    expect(response.error.message).toMatch(/grant\|deny\|reset/);
    expect(response.error.message).not.toMatch(/validate\|unvalidate/);
  }
});

// Positionals sent straight to the daemon skip the CLI reader, so the parse refusal must keep its
// typed details and --app hint on this route too.
test('settings permission with an app id in the mode slot keeps the --app hint', async () => {
  const sessionStore = makeSessionStore();
  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest('default', 'settings', {
      positionals: ['permission', 'deny', 'notifications', 'com.example.app'],
    }),
    sessionName: 'default',
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(false);
  expect(fixtureSettingsMutations).toHaveLength(0);
  if (response && !response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.hint).toBe('Pass the app with --app com.example.app.');
    expect(response.error.details).toMatchObject({
      reason: 'setting_permission_app_positional',
      dispatched: 'no',
      permission: 'notifications',
      app: 'com.example.app',
    });
  }
});

// #3179: an app-scoped change can name an app the session never opened. The app rides the request
// input; the owner receives it as the resolved app id whether or not a session is bound.
test('settings permission grant targets an explicit app with no session app bound', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-permission-explicit-app';
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['permission', 'grant', 'camera'],
      input: { app: 'com.example.app' },
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(true);
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({
    setting: 'permission',
    state: 'grant',
    appBundleId: 'com.example.app',
    options: { permissionTarget: 'camera' },
  });
});

test('settings permission grant keeps the session app when no app is named', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-permission-session-app';
  sessionStore.publish(
    sessionName,
    makeSession(sessionName, iosSimulatorDevice, {
      appBundleId: 'com.session.app',
    }),
  );

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['permission', 'grant', 'camera'],
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(true);
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({ appBundleId: 'com.session.app' });
});

test('settings permission grant prefers an explicit app over the session app', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-permission-explicit-over-session';
  sessionStore.publish(
    sessionName,
    makeSession(sessionName, iosSimulatorDevice, {
      appBundleId: 'com.session.app',
    }),
  );

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['permission', 'grant', 'camera'],
      input: { app: 'com.other.app' },
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(true);
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({ appBundleId: 'com.other.app' });
});

test('settings location on targets an explicit app on an iOS simulator', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-location-explicit-app';
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['location', 'on'],
      input: { app: 'com.example.app' },
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(true);
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({
    setting: 'location',
    state: 'on',
    appBundleId: 'com.example.app',
  });
});

test('settings Android permission grant targets an explicit app with no session app', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-permission-explicit-app';
  sessionStore.publish(sessionName, makeSession(sessionName, androidDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['permission', 'grant', 'camera'],
      input: { app: 'com.example.app' },
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(true);
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({
    setting: 'permission',
    state: 'grant',
    appBundleId: 'com.example.app',
  });
});

// Android's on/off location writes the device-wide location_mode, so a named app names nothing it
// can grant: the refusal lands before the owner is reached and before the session ref frame is spent.
test('settings Android location on refuses a named app before reaching the owner', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-location-app-refused';
  sessionStore.publish(sessionName, makeSession(sessionName, androidDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['location', 'on'],
      input: { app: 'com.example.app' },
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(false);
  expect(fixtureSettingsMutations).toHaveLength(0);
  if (response && !response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.message).toMatch(/location on applies to the target itself/);
    expect(response.error.details?.reason).toBe('setting_app_not_consumed');
    expect(response.error.details?.dispatched).toBe('no');
  }
});

// A boolean alias is the same toggle to the owner's parser, so it must carry the app the same way:
// classifying `1` as unknown used to grant location to the session app while reporting success.
test('settings iOS location 1 targets an explicit app over the session app', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-location-alias-explicit-app';
  sessionStore.publish(
    sessionName,
    makeSession(sessionName, iosSimulatorDevice, {
      appBundleId: 'com.session.app',
    }),
  );

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['location', '1'],
      input: { app: 'com.example.app' },
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(true);
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({
    setting: 'location',
    state: 'on',
    appBundleId: 'com.example.app',
  });
});

test('settings Android location true refuses a named app before reaching the owner', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-location-alias-refused';
  sessionStore.publish(sessionName, makeSession(sessionName, androidDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['location', 'true'],
      input: { app: 'com.example.app' },
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(false);
  expect(fixtureSettingsMutations).toHaveLength(0);
  if (response && !response.ok) {
    expect(response.error.details?.reason).toBe('setting_app_not_consumed');
    expect(response.error.details?.app).toBe('com.example.app');
  }
});

test('settings Android location 0 refuses a named app before reaching the owner', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-location-zero-refused';
  sessionStore.publish(sessionName, makeSession(sessionName, androidDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['location', '0'],
      input: { app: 'com.example.app' },
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(false);
  expect(fixtureSettingsMutations).toHaveLength(0);
  if (response && !response.ok) {
    expect(response.error.details?.reason).toBe('setting_app_not_consumed');
  }
});

// `location set` moves the device's own location for every family, so a named app contradicts the
// mutation everywhere. The writer forwards it (r4176656835) and this refusal answers it; the
// coordinates stay unparsed because the request must never reach the owner.
test('settings iOS location set refuses a named app before reaching the owner', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-location-set-refused';
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['location', 'set', '37.7', '-122.4'],
      input: { app: 'com.example.app' },
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(false);
  expect(fixtureSettingsMutations).toHaveLength(0);
  if (response && !response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.message).toMatch(/location set applies to the target itself/);
    expect(response.error.details?.reason).toBe('setting_app_not_consumed');
    expect(response.error.details?.dispatched).toBe('no');
  }
});

test.each([
  {
    positionals: ['timezone', 'America/New_York'],
    state: 'America/New_York',
    message: 'Time zone set to America/New_York',
  },
  {
    positionals: ['timezone', 'RESET'],
    state: 'reset',
    message: 'Time zone reset to the device default',
  },
])('settings $positionals reaches the owner as the parsed value', async (row) => {
  const sessionStore = makeSessionStore();
  const sessionName = `ios-${row.positionals[0]}-${row.state}`;
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', { positionals: row.positionals }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok && response.data).toMatchObject({ state: row.state, message: row.message });
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({
    setting: row.positionals[0],
    state: row.state,
  });
});

test('settings timezone refuses an invalid zone and a tvOS leaf before reaching the owner', async () => {
  const sessionStore = makeSessionStore();
  sessionStore.publish('ios-tz-invalid', makeSession('ios-tz-invalid', iosSimulatorDevice));
  sessionStore.publish('tvos-tz', makeSession('tvos-tz', tvOsSimulatorDevice));

  const invalid = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest('ios-tz-invalid', 'settings', {
      positionals: ['timezone', '+05:30'],
    }),
    sessionName: 'ios-tz-invalid',
    logPath: '/tmp/daemon.log',
    sessionStore,
  });
  const tvos = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest('tvos-tz', 'settings', { positionals: ['timezone', 'Asia/Kolkata'] }),
    sessionName: 'tvos-tz',
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(invalid?.ok === false && invalid.error.code).toBe('INVALID_ARGS');
  expect(tvos?.ok === false && tvos.error.code).toBe('UNSUPPORTED_OPERATION');
  expect(fixtureSettingsMutations).toHaveLength(0);
});

test.each([
  { positionals: ['locale', 'fr_ca'], state: 'fr-CA', message: 'Locale set to fr-CA' },
  {
    positionals: ['locale', 'RESET'],
    state: 'reset',
    message: 'Locale reset to the device default',
  },
])('settings $positionals reaches the owner as the parsed value', async (row) => {
  const sessionStore = makeSessionStore();
  const sessionName = `ios-${row.positionals[0]}-${row.state}`;
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', { positionals: row.positionals }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok && response.data).toMatchObject({ state: row.state, message: row.message });
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({
    setting: row.positionals[0],
    state: row.state,
  });
});

test('settings locale refuses an invalid id and a tvOS leaf before reaching the owner', async () => {
  const sessionStore = makeSessionStore();
  sessionStore.publish('ios-locale-invalid', makeSession('ios-locale-invalid', iosSimulatorDevice));
  sessionStore.publish('tvos-locale', makeSession('tvos-locale', tvOsSimulatorDevice));

  const invalid = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest('ios-locale-invalid', 'settings', {
      positionals: ['locale', 'en-u-nu-thai'],
    }),
    sessionName: 'ios-locale-invalid',
    logPath: '/tmp/daemon.log',
    sessionStore,
  });
  const tvos = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest('tvos-locale', 'settings', { positionals: ['locale', 'en_IN'] }),
    sessionName: 'tvos-locale',
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(invalid?.ok === false && invalid.error.code).toBe('INVALID_ARGS');
  expect(tvos?.ok === false && tvos.error.code).toBe('UNSUPPORTED_OPERATION');
  expect(fixtureSettingsMutations).toHaveLength(0);
});

// A macOS permission is a host-level TCC grant, so naming an app is refused rather than dropped.
test('settings mobile-data reaches the Android owner as an on/off mutation', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-mobile-data';
  sessionStore.publish(sessionName, makeSession(sessionName, androidDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', { positionals: ['mobile-data', 'off'] }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(true);
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({ setting: 'mobile-data', state: 'off' });
});

test.each([
  ['mobile-data', 'off'],
  ['keep-awake', 'off'],
  ['bluetooth', 'off'],
  ['locale', 'en_IN'],
  ['timezone', 'Asia/Kolkata'],
])('settings Android %s refuses a named app before reaching the owner', async (setting, state) => {
  const sessionStore = makeSessionStore();
  const sessionName = `android-${setting}-app-refused`;
  sessionStore.publish(sessionName, makeSession(sessionName, androidDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: [setting, state],
      input: { app: 'com.example.app' },
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(false);
  expect(fixtureSettingsMutations).toHaveLength(0);
  if (response && !response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.details?.reason).toBe('setting_app_not_consumed');
    expect(response.error.details?.dispatched).toBe('no');
  }
});

test('settings macOS permission grant refuses a named app before reaching the owner', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'macos-permission-app-refused';
  sessionStore.publish(sessionName, makeSession(sessionName, macOsDevice));

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest(sessionName, 'settings', {
      positionals: ['permission', 'grant', 'screen-recording'],
      input: { app: 'com.example.app' },
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(false);
  expect(fixtureSettingsMutations).toHaveLength(0);
  if (response && !response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.details?.reason).toBe('setting_app_not_consumed');
  }
});

const refusedForm = { available: false, reason: 'unsupported-device-kind' } as const;
const sessionAppOnly = { available: false, reason: 'unsupported-provider-mode' } as const;

/** An Android owner that serves location and permission but refuses their narrower forms. */
function narrowedAndroidFacts() {
  const runtime = snapshotRuntimeFixture();
  const available = { available: true } as const;
  const inspectFacts: typeof runtime.inspectFacts = async (device, requested) => {
    const facts = await runtime.inspectFacts(device, requested);
    return {
      ...facts,
      operations: {
        ...facts.operations,
        ...settingsRuntimeOperationFacts({
          target: available,
          unsupported: { available: false, reason: 'unsupported-provider-mode' },
          write: { location: available, permission: available },
          refusedWriteForms: {
            'location-coordinates': refusedForm,
            'permission-other-app': sessionAppOnly,
          },
        }),
      },
    };
  };
  return { inspectFacts, bindDevice: runtime.bindDevice };
}

async function runNarrowedSetting(
  options: Partial<Pick<DaemonRequest, 'positionals' | 'internal' | 'input'>>,
  session: Partial<SessionState> = { appBundleId: 'com.example.one' },
) {
  const sessionStore = makeSessionStore();
  const state = makeSession('narrowed', androidDevice, session);
  activateCompleteRefFrame(state);
  sessionStore.publish('narrowed', state);
  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest('narrowed', 'settings', options),
    sessionName: 'narrowed',
    logPath: '/tmp/daemon.log',
    sessionStore,
    ...narrowedAndroidFacts(),
  });
  return { response, frame: refFrameState(state) };
}

test.each([
  { name: 'location set', options: { positionals: ['location', 'set', '1', '2'] } },
  {
    name: 'permission for another app',
    options: { positionals: ['permission', 'grant', 'camera'], input: { app: 'com.example.two' } },
  },
  {
    name: 'permission for a Maestro app',
    options: {
      positionals: ['permission', 'grant', 'camera'],
      internal: { settingsAppBundleId: 'com.example.two' },
    },
  },
])('settings refuses a narrowed $name at admission and keeps the ref frame', async (row) => {
  const { response, frame } = await runNarrowedSetting(row.options);

  expect(response?.ok === false && response.error.code).toBe('UNSUPPORTED_OPERATION');
  expect(fixtureSettingsMutations).toHaveLength(0);
  expect(frame).toBe('active');
});

test('settings refuses a session-only permission change without a session app', async () => {
  const { response, frame } = await runNarrowedSetting(
    { positionals: ['permission', 'grant', 'camera'] },
    {},
  );

  expect(response?.ok === false && response.error.details?.reason).toBe(
    'unsupported-provider-mode',
  );
  expect(fixtureSettingsMutations).toHaveLength(0);
  expect(frame).toBe('active');
});

test.each([
  { positionals: ['location', 'off'], app: undefined },
  { positionals: ['permission', 'grant', 'camera'], app: 'com.example.one' },
])('settings $positionals still reaches a narrowed owner', async (row) => {
  const { response, frame } = await runNarrowedSetting({
    positionals: row.positionals,
    ...(row.app ? { input: { app: row.app } } : {}),
  });

  expect(response?.ok).toBe(true);
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({
    setting: row.positionals[0],
    ...(row.app ? { appBundleId: row.app } : {}),
  });
  expect(frame).toBe('expired');
});

test('settings permission keeps an explicit app on an owner that does not narrow it', async () => {
  const sessionStore = makeSessionStore();
  sessionStore.publish(
    'android-app',
    makeSession('android-app', androidDevice, { appBundleId: 'com.example.one' }),
  );

  const response = await handleSnapshotCommands({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: snapshotRequest('android-app', 'settings', {
      positionals: ['permission', 'grant', 'camera'],
      input: { app: 'com.example.two' },
    }),
    sessionName: 'android-app',
    logPath: '/tmp/daemon.log',
    sessionStore,
  });

  expect(response?.ok).toBe(true);
  expect(fixtureSettingsMutations.at(-1)).toMatchObject({ appBundleId: 'com.example.two' });
});
