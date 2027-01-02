import path from 'node:path';
import fs from 'node:fs';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { hostAccountHomeDirectory } from '@agent-device/host-kit/host-file';
import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return { ...actual, runCmd: vi.fn() };
});

vi.mock('@agent-device/host-kit/process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/process')>()),
  readProcessIdentities: vi.fn(),
}));

import { runCmd } from '@agent-device/host-kit/command';
import {
  type HostProcessIdentityFacts,
  readProcessIdentities,
} from '@agent-device/host-kit/process';
import { IOS_DEVICE, IOS_SIMULATOR, MACOS_DEVICE } from './__tests__/device-fixtures.ts';
import { observeSimulatorBootTimeMs } from './simulator-boot.ts';

const mockRunCmd = vi.mocked(runCmd);
const mockIdentities = vi.mocked(readProcessIdentities);

const BOOTED_AT = Date.UTC(2024, 0, 15, 10, 20, 30);
const LAUNCHD = '/usr/bin/coresimd/launchd_sim';
const accountHome = hostAccountHomeDirectory();
assert.ok(accountHome);
const DEFAULT_SET = path.join(accountHome, 'Library/Developer/CoreSimulator/Devices');

type IdentityRow = readonly [pid: number, facts: HostProcessIdentityFacts];

function launchd(pid: number, bootedAtMs: number, udid: string, set = DEFAULT_SET): IdentityRow {
  const command = `${LAUNCHD} -c ${path.join(set, udid, 'data/var/run/launchd_bootstrap.plist')}`;
  return [pid, { startTime: `posix:${bootedAtMs}`, command, zombie: false }];
}

/** The host runs exactly these simulators. */
function simulatorsRun(...rows: IdentityRow[]) {
  const stdout = rows.map(([pid]) => pid).join('\n');
  mockRunCmd.mockResolvedValueOnce({ exitCode: 0, stdout, stderr: '' });
  mockIdentities.mockResolvedValueOnce(new Map(rows));
}

beforeEach(() => {
  mockRunCmd.mockReset();
  mockIdentities.mockReset();
});

test('a device that is not an iOS Simulator is answered without probing the host', async () => {
  for (const device of [IOS_DEVICE, MACOS_DEVICE]) {
    assert.deepEqual(await observeSimulatorBootTimeMs(device), {
      observed: false,
      reason: 'unsupported-device',
    });
  }
  assert.equal(mockRunCmd.mock.calls.length, 0);
});

test('reads the boot from the launchd_sim that names this device and no other', async () => {
  simulatorsRun(launchd(4242, BOOTED_AT, IOS_SIMULATOR.id), launchd(7, BOOTED_AT + 1000, 'OTHER'));

  assert.deepEqual(await observeSimulatorBootTimeMs(IOS_SIMULATOR), {
    observed: true,
    bootedAtMs: BOOTED_AT,
  });
  assert.deepEqual(mockRunCmd.mock.calls[0]?.slice(0, 2), [
    '/usr/bin/pgrep',
    ['-x', 'launchd_sim'],
  ]);
  assert.deepEqual(mockIdentities.mock.calls, [[[4242, 7], { timeoutMs: 2_000 }]]);
});

test('the default simulator set follows the account when the daemon overrides HOME', async () => {
  const otherHome = mkdtempForTestSync('daemon-home-');
  const otherSet = path.join(otherHome, 'Library/Developer/CoreSimulator/Devices');
  vi.stubEnv('HOME', otherHome);
  vi.stubEnv('USERPROFILE', otherHome);
  try {
    simulatorsRun(
      launchd(42, BOOTED_AT, IOS_SIMULATOR.id),
      launchd(43, BOOTED_AT + 1000, IOS_SIMULATOR.id, otherSet),
    );
    assert.deepEqual(await observeSimulatorBootTimeMs(IOS_SIMULATOR), {
      observed: true,
      bootedAtMs: BOOTED_AT,
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

test('the newest boot wins when a device appears in more than one row', async () => {
  const newest = BOOTED_AT + 90_000;
  simulatorsRun(
    launchd(4343, newest, IOS_SIMULATOR.id),
    launchd(4242, BOOTED_AT, IOS_SIMULATOR.id),
  );
  assert.deepEqual(await observeSimulatorBootTimeMs(IOS_SIMULATOR), {
    observed: true,
    bootedAtMs: newest,
  });
});

const UNOBSERVED = { observed: false, reason: 'unobserved' };

test('a newer boot of the same UDID in another set cannot prove a reboot', async () => {
  const scoped = { ...IOS_SIMULATOR, simulatorSetPath: '/private/device sets/one' };
  const first = launchd(42, BOOTED_AT, scoped.id, scoped.simulatorSetPath);
  const second = launchd(43, BOOTED_AT + 1000, scoped.id, '/private/device sets/two');
  simulatorsRun(first, second, launchd(44, BOOTED_AT + 2000, scoped.id));
  assert.deepEqual(await observeSimulatorBootTimeMs(scoped), {
    observed: true,
    bootedAtMs: BOOTED_AT,
  });
  simulatorsRun(second);
  assert.deepEqual(await observeSimulatorBootTimeMs(scoped), UNOBSERVED);
  simulatorsRun(first);
  assert.deepEqual(await observeSimulatorBootTimeMs(IOS_SIMULATOR), UNOBSERVED);
});

test('a trailing argument does not hide a boot or turn a longer filename into a match', async () => {
  const [pid, row] = launchd(42, BOOTED_AT, IOS_SIMULATOR.id);
  simulatorsRun([pid, { ...row, command: row.command + ' --extra' }]);
  assert.deepEqual(await observeSimulatorBootTimeMs(IOS_SIMULATOR), {
    observed: true,
    bootedAtMs: BOOTED_AT,
  });
  simulatorsRun([pid, { ...row, command: row.command + '.other' }]);
  assert.deepEqual(await observeSimulatorBootTimeMs(IOS_SIMULATOR), UNOBSERVED);
});

test('a symlinked set matches its canonical launchd_sim path', async () => {
  const dir = mkdtempForTestSync('simulator-boot-');
  const target = path.join(dir, 'device set');
  const alias = path.join(dir, 'alias');
  fs.mkdirSync(target);
  fs.symlinkSync(target, alias, 'junction');
  simulatorsRun(launchd(42, BOOTED_AT, IOS_SIMULATOR.id, fs.realpathSync(target)));
  const result = await observeSimulatorBootTimeMs({ ...IOS_SIMULATOR, simulatorSetPath: alias });
  assert.deepEqual(result, { observed: true, bootedAtMs: BOOTED_AT });
});

test('another device launchd_sim answers nothing about this one', async () => {
  simulatorsRun(launchd(4242, BOOTED_AT, 'OTHER-UDID'));
  assert.deepEqual(await observeSimulatorBootTimeMs(IOS_SIMULATOR), UNOBSERVED);
});

test('a boot that begins after the probe instant is a moved clock, not evidence', async () => {
  simulatorsRun(launchd(4242, Date.UTC(2099, 0, 15), IOS_SIMULATOR.id));
  assert.deepEqual(await observeSimulatorBootTimeMs(IOS_SIMULATOR), UNOBSERVED);
});

test('an absent launchd_sim or a failed probe leaves the caller as cautious as it was', async () => {
  mockRunCmd.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: '' });
  assert.deepEqual(await observeSimulatorBootTimeMs(IOS_SIMULATOR), UNOBSERVED);
  mockRunCmd.mockRejectedValueOnce(new Error('pgrep unavailable'));
  assert.deepEqual(await observeSimulatorBootTimeMs(IOS_SIMULATOR), UNOBSERVED);
  assert.equal(mockIdentities.mock.calls.length, 0);

  simulatorsRun([4242, { startTime: null, command: null, zombie: null }]);
  assert.deepEqual(await observeSimulatorBootTimeMs(IOS_SIMULATOR), UNOBSERVED);
});
