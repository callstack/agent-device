import { afterEach, beforeEach, expect, test } from 'vitest';
import { settingsRuntimeOperationFacts } from '@agent-device/contracts/settings-runtime';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { handleSnapshotCommands as handleProductionSnapshotCommands } from '../../../sessions/handlers/snapshot.ts';
import { providerDeviceAdmissionFixture } from '../../../__tests__/support/provider-device-admission-fixture.ts';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';
import { platformResourceCleanupFixture } from '../../../__tests__/support/platform-resource-cleanup-fixture.ts';
import {
  fixtureSettingsMutations,
  resetSnapshotRuntimeFixture,
  snapshotRuntimeFixture,
} from '../../../__tests__/support/snapshot-runtime-fixture.ts';
import {
  androidDevice,
  makeSession,
  makeSessionStore,
  snapshotRequest,
} from '../../../__tests__/support/handlers/snapshot-handler.fixtures.ts';
import { activateCompleteRefFrame, refFrameState } from '../../../core/ref-frame.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type { SessionState } from '../../../core/session-state.ts';

// Settings write forms an owner narrows, as ADC narrows `location set` and other-app permissions.
const providerAdmission = providerDeviceAdmissionFixture();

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
