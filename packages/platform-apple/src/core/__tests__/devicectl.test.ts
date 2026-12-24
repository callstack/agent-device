import { test, vi } from 'vitest';
import assert from 'node:assert/strict';

import {
  AppError,
  createRequestCanceledError,
  isRequestCanceledError,
} from '@agent-device/kernel/errors';
import { isCommandTimeoutError } from '@agent-device/host-kit/command';

vi.mock('../tool-provider.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tool-provider.ts')>();
  return {
    ...actual,
    runXcrun: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
  };
});
vi.mock('@agent-device/host-kit/host-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/host-file')>();
  return {
    ...actual,
    hostTemporaryDirectory: () => '/tmp',
    readHostTextFile: vi.fn(async () => ''),
    unlinkHostFile: vi.fn(async () => {}),
  };
});

import { readHostTextFile, unlinkHostFile } from '@agent-device/host-kit/host-file';
import {
  parseIosDeviceAppsPayload,
  parseIosDeviceProcessesPayload,
  resolveIosDevicectlHint,
  runIosDevicectlJsonRequest,
} from '../devicectl.ts';
import { listIosApps } from '../app-resolution.ts';
import { runXcrun } from '../tool-provider.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';

const PHYSICAL_DEVICE: DeviceInfo = {
  platform: 'apple',
  id: 'physical-device-list-1',
  name: 'iPhone',
  kind: 'device',
  booted: true,
};

const mockRunXcrun = vi.mocked(runXcrun);
const mockReadHostTextFile = vi.mocked(readHostTextFile);
const mockUnlinkHostFile = vi.mocked(unlinkHostFile);

test('parseIosDeviceAppsPayload maps devicectl app entries', () => {
  const apps = parseIosDeviceAppsPayload({
    result: {
      apps: [
        {
          bundleIdentifier: 'com.apple.Maps',
          name: 'Maps',
          url: 'file:///Applications/Maps.app/',
        },
        {
          bundleIdentifier: 'com.example.NoName',
        },
      ],
    },
  });

  assert.equal(apps.length, 2);
  assert.deepEqual(apps[0], {
    bundleId: 'com.apple.Maps',
    name: 'Maps',
    url: 'file:///Applications/Maps.app/',
  });
  assert.equal(apps[1]!.bundleId, 'com.example.NoName');
  assert.equal(apps[1]!.name, 'com.example.NoName');
  assert.equal(apps[1]!.url, undefined);
});

test('parseIosDeviceAppsPayload ignores malformed entries', () => {
  const apps = parseIosDeviceAppsPayload({
    result: {
      apps: [null, {}, { name: 'Missing bundle id' }, { bundleIdentifier: '' }],
    },
  });
  assert.deepEqual(apps, []);
});

test('parseIosDeviceProcessesPayload maps running process entries', () => {
  const processes = parseIosDeviceProcessesPayload({
    result: {
      runningProcesses: [
        {
          executable: 'file:///private/var/containers/Bundle/Application/ABC123/Demo.app/Demo',
          processIdentifier: 421,
        },
        {
          executable: 'file:///usr/libexec/backboardd',
          processIdentifier: 72,
        },
      ],
    },
  });

  assert.deepEqual(processes, [
    {
      executable: 'file:///private/var/containers/Bundle/Application/ABC123/Demo.app/Demo',
      pid: 421,
    },
    {
      executable: 'file:///usr/libexec/backboardd',
      pid: 72,
    },
  ]);
});

test('resolveIosDevicectlHint names the developer disk image when that is all it reports', () => {
  // Observed on a freshly paired iPhone: unlocked, trusted, `available (paired)`
  // in Xcode, and still unusable. This line used to be answered with Developer
  // Mode advice, which is right often enough to survive as a guess and wrong
  // whenever Xcode simply has not finished installing device support on a phone
  // whose toggle is already on (#2683). The device reports both states apart, so
  // the hint answers the one the output named.
  const hint = resolveIosDevicectlHint(
    '',
    'Failed to launch iOS app: The developer disk image could not be mounted on this device. (com.apple.dt.CoreDeviceError error 12040 (0x2F08))',
  );

  assert.match(String(hint), /device support/i);
  assert.doesNotMatch(String(hint), /Developer Mode/);
});

test('resolveIosDevicectlHint names Developer Mode when the output says both', () => {
  // The pairing this hint was written for: a phone with the toggle off cannot
  // mount the image either, so the toggle is the thing to fix and the direction
  // that genuinely holds (#2683).
  const hint = resolveIosDevicectlHint(
    '',
    'The operation failed because Developer Mode is disabled. The developer disk image could not be mounted on this device.',
  );

  assert.match(String(hint), /Developer Mode/);
  assert.match(String(hint), /Privacy & Security/);
});

test('resolveIosDevicectlHint reports the Developer Mode status devicectl states outright', () => {
  const hint = resolveIosDevicectlHint(
    '',
    'The operation failed because Developer Mode is disabled.',
  );

  assert.match(String(hint), /Developer Mode/);
});

test('resolveIosDevicectlHint explains how to pair an unpaired device', () => {
  const hint = resolveIosDevicectlHint(
    '',
    'The device must be paired before it can be connected. (com.apple.dt.CoreDeviceError error 2 (0x02))',
  );

  assert.match(String(hint), /Trust prompt/);
  assert.match(String(hint), /passcode/);
});

test('resolveIosDevicectlHint reads error 7000 from the typed error, whatever the path contains', () => {
  // Domain, code and text captured from devicectl on a physical iPhone, with the name replaced.
  const stderr =
    'ERROR: Failed to retrieve the file node for Retired/PasscodeDemo.ips (com.apple.dt.CoreDeviceError error 7000 (0x1B58))';
  const hintFor = (domain: string, code: number) =>
    String(resolveIosDevicectlHint('', stderr, { domain, code }));

  assert.match(hintFor('com.apple.dt.CoreDeviceError', 7000), /may not exist/);
  assert.doesNotMatch(hintFor('com.apple.dt.CoreDeviceError', 7000), /unlock/i);
  assert.doesNotMatch(hintFor('com.apple.dt.CoreDeviceError', 70001), /may not exist/);
  assert.doesNotMatch(hintFor('NSPOSIXErrorDomain', 7000), /may not exist/);
});

test('resolveIosDevicectlHint suggests unlocking on locked-device and CoreDevice timeout errors', () => {
  assert.match(String(resolveIosDevicectlHint('', 'The device is locked.')), /Unlock the device/);
  assert.match(
    String(resolveIosDevicectlHint('', 'CoreDeviceService timed out')),
    /Unlock the device/,
  );
});

test('resolveIosDevicectlHint still returns null for an unrecognised failure', () => {
  assert.equal(resolveIosDevicectlHint('', 'some unrelated devicectl explosion'), null);
});

test('runIosDevicectlJsonRequest reports a non-zero exit as a typed failure instead of throwing', async () => {
  mockRunXcrun.mockResolvedValue({ exitCode: 2, stdout: '', stderr: 'no such option --displays' });
  mockReadHostTextFile.mockResolvedValue('');
  mockUnlinkHostFile.mockClear();

  const outcome = await runIosDevicectlJsonRequest({
    jsonPrefix: 'agent-device-test',
    args: ['devicectl', 'device', 'info', 'displays', '--device', 'UDID-1'],
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'command-failed');
  assert.equal(outcome.result?.stderr, 'no such option --displays');
  assert.equal(mockUnlinkHostFile.mock.calls.length, 1);
});

test('runIosDevicectlJsonRequest separates a malformed payload from a failed command', async () => {
  mockRunXcrun.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  mockReadHostTextFile.mockResolvedValue('{"result": ');

  const outcome = await runIosDevicectlJsonRequest({
    jsonPrefix: 'agent-device-test',
    args: ['devicectl', 'device', 'info', 'displays', '--device', 'UDID-1'],
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'unreadable-json');
  assert.match(String(outcome.cause), /JSON|Unexpected/);
});

test('runIosDevicectlJsonRequest lets an exec timeout stay a timeout', async () => {
  mockRunXcrun.mockRejectedValue(
    new AppError('COMMAND_FAILED', 'xcrun timed out after 5000ms', {
      cmd: 'xcrun',
      args: ['devicectl'],
      timeoutMs: 5_000,
    }),
  );

  await assert.rejects(
    runIosDevicectlJsonRequest({
      jsonPrefix: 'agent-device-test',
      args: ['devicectl', 'device', 'info', 'displays', '--device', 'UDID-1'],
      timeoutMs: 5_000,
    }),
    (error: unknown) => isCommandTimeoutError(error),
  );
  mockRunXcrun.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
});

test('runIosDevicectlJsonRequest still tolerates a recognized failure', async () => {
  mockRunXcrun.mockResolvedValue({ exitCode: 1, stdout: '', stderr: '' });
  mockReadHostTextFile.mockResolvedValue('{"error":{"code":7}}');

  const outcome = await runIosDevicectlJsonRequest({
    jsonPrefix: 'agent-device-test',
    args: ['devicectl', 'device', 'process', 'terminate', '--device', 'UDID-1'],
    tolerateFailure: (error) => error.code === 7,
  });

  assert.equal(outcome.ok, true);
});

test('runIosDevicectlJsonRequest parses the failure and its cause, and drops mistyped fields', async () => {
  mockRunXcrun.mockResolvedValue({ exitCode: 1, stdout: '', stderr: '' });
  const cause = { error: { domain: 'NSPOSIXErrorDomain', code: '3' } };
  mockReadHostTextFile.mockResolvedValue(
    JSON.stringify({ error: { domain: 'D', code: 7000, userInfo: { NSUnderlyingError: cause } } }),
  );

  const outcome = await runIosDevicectlJsonRequest({
    jsonPrefix: 'agent-device-test',
    args: ['devicectl', 'device', 'copy', 'from'],
  });

  assert.ok(!outcome.ok);
  assert.deepEqual(outcome.error, {
    domain: 'D',
    code: 7000,
    underlying: { domain: 'NSPOSIXErrorDomain', code: undefined, underlying: undefined },
  });
});

test('runIosDevicectlJsonRequest passes the caller signal to the launch boundary', async () => {
  mockRunXcrun.mockClear();
  mockRunXcrun.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  mockReadHostTextFile.mockResolvedValue('{}');
  const controller = new AbortController();

  // The mock stands in for exec: it must observe the signal at launch, where the real
  // host exec kills the in-flight child on abort and rejects an aborted signal before spawn.
  await runIosDevicectlJsonRequest({
    jsonPrefix: 'agent-device-test',
    args: ['devicectl', 'device', 'info', 'apps', '--device', 'UDID-1'],
    signal: controller.signal,
  });

  assert.equal(mockRunXcrun.mock.calls.length, 1);
  const launchOptions = mockRunXcrun.mock.lastCall?.[1];
  assert.equal(launchOptions?.signal, controller.signal);
});

test('listIosApps answers a normal physical listing without a signal', async () => {
  mockRunXcrun.mockClear();
  mockRunXcrun.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  mockReadHostTextFile.mockResolvedValue(
    JSON.stringify({
      result: {
        apps: [{ bundleIdentifier: 'com.apple.Maps', name: 'Maps' }],
      },
    }),
  );

  const apps = await listIosApps(PHYSICAL_DEVICE, 'all');

  assert.deepEqual(apps, [{ bundleId: 'com.apple.Maps', name: 'Maps', url: undefined }]);
  assert.equal(mockRunXcrun.mock.calls.length, 1);
  const launchOptions = mockRunXcrun.mock.lastCall?.[1];
  assert.equal(launchOptions?.signal, undefined);
});

test('listIosApps refuses an already-aborted signal before launching devicectl', async () => {
  mockRunXcrun.mockClear();
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () => listIosApps(PHYSICAL_DEVICE, 'all', { signal: controller.signal }),
    (error: unknown) => isRequestCanceledError(error),
  );
  assert.equal(mockRunXcrun.mock.calls.length, 0);
});

test('listIosApps cancels an in-flight physical listing with the caller signal', async () => {
  const controller = new AbortController();
  const jsonPaths: string[] = [];
  mockRunXcrun.mockClear();
  mockUnlinkHostFile.mockClear();
  mockRunXcrun.mockImplementation(async (args, options) => {
    const flagIndex = args.indexOf('--json-output');
    assert.ok(flagIndex >= 0, 'the devicectl launch must carry --json-output');
    const jsonPath = args[flagIndex + 1];
    assert.ok(jsonPath, '--json-output must carry a path');
    jsonPaths.push(jsonPath);
    assert.equal(controller.signal.aborted, false, 'the listing starts before the abort');
    assert.equal(
      options?.signal,
      controller.signal,
      'the caller signal reaches the devicectl launch',
    );
    // Stand in for the host exec: after it registers its abort handler, the abort
    // ends an in-flight child and exec answers with its own typed cancellation.
    await new Promise((_resolve, reject) => {
      const onAbort = () => reject(createRequestCanceledError({ deviceId: PHYSICAL_DEVICE.id }));
      controller.signal.addEventListener('abort', onAbort, { once: true });
      controller.abort();
    });
    return { exitCode: 0, stdout: '', stderr: '' };
  });

  await assert.rejects(
    () => listIosApps(PHYSICAL_DEVICE, 'all', { signal: controller.signal }),
    (error: unknown) => isRequestCanceledError(error),
  );
  assert.equal(mockRunXcrun.mock.calls.length, 1);
  // The canceled launch's `--json-output` payload path is unlinked by cleanup. No real file exists.
  assert.deepEqual(
    mockUnlinkHostFile.mock.calls.map(([path]) => path),
    jsonPaths,
  );
});
