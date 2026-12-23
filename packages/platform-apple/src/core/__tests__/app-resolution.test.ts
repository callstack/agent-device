import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';

const { mockRunSimctl, commandShapes } = vi.hoisted(() => ({
  mockRunSimctl: vi.fn(),
  commandShapes: vi.fn(),
}));

vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmd: async (cmd: string, args: string[], options: unknown) => {
    commandShapes(cmd, args);
    return { exitCode: 0, stderr: '', ...(await mockRunSimctl(args.slice(1), options)) };
  },
}));

import {
  detectSoleRunningIosSimulatorApp,
  findIosSimulatorInstalledApp,
  listRunningIosSimulatorAppsForPid,
  resolveIosApp,
} from '../app-resolution.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';

const bootedSimulator: DeviceInfo = {
  platform: 'apple',
  id: 'sim-1',
  name: 'iPhone 16',
  kind: 'simulator',
  booted: true,
};

afterEach(() => {
  for (const [cmd, args] of commandShapes.mock.calls) {
    assert.equal(cmd, 'xcrun');
    assert.equal(args[0], 'simctl');
  }
});

beforeEach(() => {
  commandShapes.mockClear();
  mockRunSimctl.mockReset();
  mockRunSimctl.mockResolvedValue({
    stdout: JSON.stringify({
      'com.example.demo': { CFBundleDisplayName: 'Demo' },
      'com.apple.Preferences': { CFBundleDisplayName: 'Settings' },
      'com.booking.app': { CFBundleDisplayName: 'Booking.com' },
    }),
  });
});

test('resolveIosApp passes a dotted target through without listing apps by default', async () => {
  assert.equal(await resolveIosApp(bootedSimulator, 'Booking.com'), 'Booking.com');
  assert.equal(mockRunSimctl.mock.calls.length, 0);
});

test.for([
  { label: 'a failed listapps', reply: { stdout: '', stderr: 'CoreSimulator error', exitCode: 1 } },
  { label: 'an unparsable listapps answer', reply: { stdout: 'garbage', stderr: '', exitCode: 0 } },
])(
  'resolveIosApp reports $label as an enumeration failure, not a missing app',
  async ({ reply }) => {
    mockRunSimctl.mockResolvedValue(reply);
    for (const [target, options] of [
      ['com.example.unlisted', { installedOnly: true }],
      ['Unlisted', {}],
    ] as const) {
      await assert.rejects(
        () => resolveIosApp(bootedSimulator, target, options),
        (error: unknown) =>
          error instanceof AppError &&
          error.code === 'COMMAND_FAILED' &&
          error.details?.reason === 'app-list-unreadable',
      );
    }
  },
);

test('resolveIosApp installedOnly re-checks a name an earlier resolution cached', async () => {
  assert.equal(await resolveIosApp(bootedSimulator, 'Demo'), 'com.example.demo');
  mockRunSimctl.mockResolvedValue({ stdout: JSON.stringify({}) });

  assert.equal(await resolveIosApp(bootedSimulator, 'Demo'), 'com.example.demo');
  await assert.rejects(
    () => resolveIosApp(bootedSimulator, 'Demo', { installedOnly: true }),
    (error: unknown) => error instanceof AppError && error.code === 'APP_NOT_INSTALLED',
  );
});

test('resolveIosApp installedOnly matches installed bundle ids, then display names, else refuses', async () => {
  const installedOnly = { installedOnly: true } as const;
  assert.equal(
    await resolveIosApp(bootedSimulator, 'com.example.demo', installedOnly),
    'com.example.demo',
  );
  assert.equal(
    await resolveIosApp(bootedSimulator, 'Booking.com', installedOnly),
    'com.booking.app',
  );
  await assert.rejects(
    () => resolveIosApp(bootedSimulator, 'com.example.missing', installedOnly),
    (error: unknown) => error instanceof AppError && error.code === 'APP_NOT_INSTALLED',
  );
});

test('resolveIosApp prefers an exact dotless bundle id over another app with that display name', async () => {
  mockRunSimctl.mockResolvedValue({
    stdout: JSON.stringify({
      'sample-app': { CFBundleDisplayName: 'Sample' },
      'com.example.other': { CFBundleDisplayName: 'sample-app' },
    }),
  });

  assert.equal(await resolveIosApp(bootedSimulator, 'sample-app'), 'sample-app');
  assert.equal(
    await resolveIosApp(bootedSimulator, 'sample-app', { installedOnly: true }),
    'sample-app',
  );
  assert.equal(await resolveIosApp(bootedSimulator, 'Sample'), 'sample-app');
});

test('findIosSimulatorInstalledApp verifies exact bundle ids and app-name aliases', async () => {
  assert.equal(
    await findIosSimulatorInstalledApp(bootedSimulator, 'com.example.demo'),
    'com.example.demo',
  );
  assert.equal(
    await findIosSimulatorInstalledApp(bootedSimulator, 'Settings'),
    'com.apple.Preferences',
  );
  assert.equal(
    await findIosSimulatorInstalledApp(bootedSimulator, 'com.example.missing'),
    undefined,
  );
});

test('findIosSimulatorInstalledApp answers not-here for an ambiguous name, an uninstalled alias target, or an unreadable app list', async () => {
  mockRunSimctl.mockResolvedValue({
    stdout: JSON.stringify({
      'com.example.one': { CFBundleDisplayName: 'Twin' },
      'com.example.two': { CFBundleDisplayName: 'Twin' },
    }),
  });
  assert.equal(await findIosSimulatorInstalledApp(bootedSimulator, 'Twin'), undefined);
  assert.equal(await findIosSimulatorInstalledApp(bootedSimulator, 'settings'), undefined);

  mockRunSimctl.mockResolvedValue({ stdout: '', stderr: 'CoreSimulator error', exitCode: 1 });
  assert.equal(await findIosSimulatorInstalledApp(bootedSimulator, 'com.example.one'), undefined);
});

test('findIosSimulatorInstalledApp does not probe a stopped simulator', async () => {
  assert.equal(
    await findIosSimulatorInstalledApp({ ...bootedSimulator, booted: false }, 'com.example.demo'),
    undefined,
  );
  assert.equal(mockRunSimctl.mock.calls.length, 0);
});

function mockLaunchctlAndListapps(runningBundleIds: string[]): void {
  mockRunSimctl.mockImplementation(async (args: string[]) => {
    if (args[0] === 'spawn') {
      const lines = runningBundleIds.map(
        (bundleId, index) => `${1000 + index}\t0\tUIKitApplication:${bundleId}[abcd][rb-legacy]`,
      );
      // Non-UIKitApplication launchd jobs (system daemons) are mixed in on a
      // real device and must be ignored, not just absent.
      return {
        exitCode: 0,
        stdout: `PID\tStatus\tLabel\n-\t0\tcom.apple.cfprefsd\n${lines.join('\n')}`,
      };
    }
    return {
      stdout: JSON.stringify({
        'com.example.demo': { CFBundleDisplayName: 'Demo' },
        'com.apple.Preferences': { CFBundleDisplayName: 'Settings' },
      }),
    };
  });
}

test('detectSoleRunningIosSimulatorApp cross-references launchctl against installed apps', async () => {
  // com.apple.family is a launchd job that shows up as UIKitApplication but
  // is not a real installed app (not in `simctl listapps`) — it must be
  // filtered out, leaving Preferences as the sole confident candidate.
  mockLaunchctlAndListapps(['com.apple.Preferences', 'com.apple.family']);

  assert.deepEqual(await detectSoleRunningIosSimulatorApp(bootedSimulator), {
    bundleId: 'com.apple.Preferences',
    name: 'Settings',
  });
});

test('detectSoleRunningIosSimulatorApp refuses to guess between two running apps', async () => {
  mockLaunchctlAndListapps(['com.apple.Preferences', 'com.example.demo']);

  assert.equal(await detectSoleRunningIosSimulatorApp(bootedSimulator), undefined);
});

test('detectSoleRunningIosSimulatorApp returns undefined when nothing is running', async () => {
  mockLaunchctlAndListapps([]);

  assert.equal(await detectSoleRunningIosSimulatorApp(bootedSimulator), undefined);
});

test('detectSoleRunningIosSimulatorApp treats a failed probe as inconclusive', async () => {
  mockRunSimctl.mockImplementation(async (args: string[]) => {
    if (args[0] === 'spawn') return { exitCode: 1, stdout: '' };
    return {
      stdout: JSON.stringify({ 'com.apple.Preferences': { CFBundleDisplayName: 'Settings' } }),
    };
  });

  assert.equal(await detectSoleRunningIosSimulatorApp(bootedSimulator), undefined);
});

test('detectSoleRunningIosSimulatorApp catches a rejecting launchctl probe (timeout/spawn failure)', async () => {
  mockRunSimctl.mockImplementation(async (args: string[]) => {
    if (args[0] === 'spawn') throw new Error('xcrun timed out after 3000ms');
    return {
      stdout: JSON.stringify({ 'com.apple.Preferences': { CFBundleDisplayName: 'Settings' } }),
    };
  });

  assert.equal(await detectSoleRunningIosSimulatorApp(bootedSimulator), undefined);
});

test('detectSoleRunningIosSimulatorApp catches a rejecting listapps probe (timeout/spawn failure)', async () => {
  mockRunSimctl.mockImplementation(async (args: string[]) => {
    if (args[0] === 'spawn') {
      return {
        exitCode: 0,
        stdout:
          'PID\tStatus\tLabel\n1000\t0\tUIKitApplication:com.apple.Preferences[abcd][rb-legacy]',
      };
    }
    throw new Error('xcrun timed out after 3000ms');
  });

  assert.equal(await detectSoleRunningIosSimulatorApp(bootedSimulator), undefined);
});

test('detectSoleRunningIosSimulatorApp bounds the listapps probe with a timeout', async () => {
  mockLaunchctlAndListapps(['com.apple.Preferences']);

  await detectSoleRunningIosSimulatorApp(bootedSimulator);

  const listappsCall = mockRunSimctl.mock.calls.find(([args]) => args[0] === 'listapps');
  assert.equal(typeof listappsCall?.[1]?.timeoutMs, 'number');
  assert.ok((listappsCall?.[1]?.timeoutMs ?? 0) > 0);
});

test('detectSoleRunningIosSimulatorApp does not probe a stopped simulator', async () => {
  assert.equal(
    await detectSoleRunningIosSimulatorApp({ ...bootedSimulator, booted: false }),
    undefined,
  );
  assert.equal(mockRunSimctl.mock.calls.length, 0);
});

/** `launchctl list` jobs as pid and bundle id, and the installed apps `simctl listapps` reports. */
function mockAppJobs(jobs: Array<[pid: string, bundleId: string]>, installed: string[]): void {
  mockRunSimctl.mockImplementation(async (args: string[]) => {
    if (args[0] === 'spawn') {
      const lines = jobs.map(([pid, id]) => `${pid}\t0\tUIKitApplication:${id}[abcd][rb-legacy]`);
      return { exitCode: 0, stdout: `PID\tStatus\tLabel\n${lines.join('\n')}` };
    }
    return { stdout: JSON.stringify(Object.fromEntries(installed.map((id) => [id, {}]))) };
  });
}

test('listRunningIosSimulatorAppsForPid names the installed app running as the owner pid', async () => {
  mockAppJobs(
    [
      ['35241', 'com.apple.mobilecal'],
      ['73890', 'com.example.demo'],
      ['34847', 'com.apple.Spotlight'],
    ],
    ['com.apple.mobilecal', 'com.example.demo'],
  );

  assert.deepEqual(await listRunningIosSimulatorAppsForPid(bootedSimulator, 73890), [
    'com.example.demo',
  ]);
  // SpringBoard runs no app job, and a job that is not an installed app names nothing.
  assert.deepEqual(await listRunningIosSimulatorAppsForPid(bootedSimulator, 34847), []);
});

test('listRunningIosSimulatorAppsForPid never names the runner or a system surface host', async () => {
  mockAppJobs(
    [
      ['5099', 'com.callstack.agentdevice.runner.uitests.xctrunner'],
      ['6100', 'com.apple.SafariViewService'],
    ],
    ['com.callstack.agentdevice.runner.uitests.xctrunner', 'com.apple.SafariViewService'],
  );

  assert.deepEqual(await listRunningIosSimulatorAppsForPid(bootedSimulator, 5099), []);
  assert.deepEqual(await listRunningIosSimulatorAppsForPid(bootedSimulator, 6100), []);
});

test('listRunningIosSimulatorAppsForPid reports every app on one pid, and rejects a failed probe', async () => {
  mockAppJobs(
    [
      ['700', 'com.example.demo'],
      ['700', 'com.apple.Preferences'],
    ],
    ['com.example.demo', 'com.apple.Preferences'],
  );
  assert.deepEqual(await listRunningIosSimulatorAppsForPid(bootedSimulator, 700), [
    'com.example.demo',
    'com.apple.Preferences',
  ]);

  mockRunSimctl.mockImplementation(async (args: string[]) =>
    args[0] === 'spawn' ? { exitCode: 1, stdout: '' } : { stdout: '{}' },
  );
  await assert.rejects(listRunningIosSimulatorAppsForPid(bootedSimulator, 700));
});
