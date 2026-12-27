import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { IOS_DEVICE, IOS_SIMULATOR, MACOS_DEVICE } from './device-fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.ts';
import {
  isTestmanagerdControlSessionStallLog,
  readPhysicalTestmanagerdControlSessionStall,
  RUNNER_TESTMANAGERD_CONTROL_SESSION_STALLED_HINT,
} from '../runner-testmanagerd-stall.ts';
import {
  isRetryableRunnerError,
  RUNNER_EXCHANGE_REASONS,
  shouldRebuildCachedRunnerArtifact,
  shouldRestartRunnerAfterReadinessPreflight,
  shouldRestartRunnerBeforeCommandSend,
  shouldRetryRunnerConnectError,
} from '../runner-error-classification.ts';
import { waitForRunner, type RunnerConnectionSession } from '../runner-startup-transport.ts';

const STALLED_TESTMANAGERD_LOG = [
  '14:23:52.865 xcodebuild[2300:7245524] Waiting for Core Device device Baek (Connected, iOS 18.7.11 22H384, 2F0B24D1-22BC-5A11-A34C-E97F90B7CF1D) to become available',
  '14:23:52.866 xcodebuild[2300:7245438] Connecting to service com.apple.dt.testmanagerd.remote on Core Device device Baek (Connected, iOS 18.7.11 22H384, 2F0B24D1-22BC-5A11-A34C-E97F90B7CF1D)',
  '14:23:52.878 xcodebuild[2300:7245528] Successfully connected to service com.apple.dt.testmanagerd.remote on Core Device device Baek (Connected, iOS 18.7.11 22H384, 2F0B24D1-22BC-5A11-A34C-E97F90B7CF1D)',
  '14:23:52.879 xcodebuild[2300:7245528] Successfully connected to testmanagerd',
  '14:23:52.879 xcodebuild[2300:7245528] Initiating control session with IDE capabilities: <XCTCapabilities: 0x798a978780>: {',
  '    "report crashes capability" = 3;',
  '}',
].join('\n');

const HEALTHY_TESTMANAGERD_LOG = [
  STALLED_TESTMANAGERD_LOG,
  '14:15:07.109 xcodebuild[97990:7229166] Got reply to control session initiation request (result:error): <XCTCapabilities: 0x752cdd40a0>: {',
  '    "authorize test session capability" = 1;',
  '}: (null)',
].join('\n');

function writeXcresultTestmanagerdLog(params: {
  derivedPath: string;
  bundleName: string;
  deviceDirName: string;
  content: string;
  mtimeMs?: number;
}): string {
  const bundleDir = path.join(params.derivedPath, 'Logs', 'Test', params.bundleName);
  const diagDir = path.join(bundleDir, 'Staging', '1_Test', 'Diagnostics', params.deviceDirName);
  fs.mkdirSync(diagDir, { recursive: true });
  const logPath = path.join(diagDir, 'testmanagerd.log');
  fs.writeFileSync(logPath, params.content, 'utf8');
  if (params.mtimeMs !== undefined) {
    const mtime = new Date(params.mtimeMs);
    fs.utimesSync(logPath, mtime, mtime);
    fs.utimesSync(bundleDir, mtime, mtime);
  }
  return logPath;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('isTestmanagerdControlSessionStallLog requires positive connection + initiation without reply', () => {
  assert.equal(isTestmanagerdControlSessionStallLog(STALLED_TESTMANAGERD_LOG), true);
  assert.equal(isTestmanagerdControlSessionStallLog(HEALTHY_TESTMANAGERD_LOG), false);
  assert.equal(isTestmanagerdControlSessionStallLog(''), false);
  assert.equal(
    isTestmanagerdControlSessionStallLog('Successfully connected to testmanagerd\n'),
    false,
  );
});

test('readPhysicalTestmanagerdControlSessionStall detects stalled physical iOS bundle and respects launch boundary', () => {
  const derivedPath = mkdtempForTestSync('agent-device-testmanagerd-stall-');
  const now = Date.now();
  const logPath = writeXcresultTestmanagerdLog({
    derivedPath,
    bundleName: 'Test-AgentDeviceRunner-2026.12.27_14-23-52--0800.xcresult',
    deviceDirName: `Baek_${IOS_DEVICE.id}`,
    content: STALLED_TESTMANAGERD_LOG,
    mtimeMs: now,
  });

  const detected = readPhysicalTestmanagerdControlSessionStall({
    device: IOS_DEVICE,
    derivedPath,
    launchedAtMs: now - 1_000,
  });
  assert.deepEqual(detected, { stalled: true, testmanagerdLogPath: logPath });

  // A bundle older than this launch's timestamp must not be blamed on a fresh launch.
  const stale = readPhysicalTestmanagerdControlSessionStall({
    device: IOS_DEVICE,
    derivedPath,
    launchedAtMs: now + 60_000,
  });
  assert.deepEqual(stale, { stalled: false });

  // An adopted session with no launch timestamp never scans historical bundles.
  assert.deepEqual(
    readPhysicalTestmanagerdControlSessionStall({
      device: IOS_DEVICE,
      derivedPath,
      launchedAtMs: undefined,
    }),
    { stalled: false },
  );

  // Simulators, macOS hosts, and non-iOS/iPadOS physical devices (tvOS/visionOS) are skipped.
  assert.deepEqual(
    readPhysicalTestmanagerdControlSessionStall({
      device: IOS_SIMULATOR,
      derivedPath,
      launchedAtMs: now - 1_000,
    }),
    { stalled: false },
  );
  assert.deepEqual(
    readPhysicalTestmanagerdControlSessionStall({
      device: MACOS_DEVICE,
      derivedPath,
      launchedAtMs: now - 1_000,
    }),
    { stalled: false },
  );
  assert.deepEqual(
    readPhysicalTestmanagerdControlSessionStall({
      device: { ...IOS_DEVICE, appleOs: 'tvos', target: 'tv' },
      derivedPath,
      launchedAtMs: now - 1_000,
    }),
    { stalled: false },
  );

  // An old testmanagerd.log inside a newly touched .xcresult directory is ignored.
  const oldLogTime = new Date(now - 120_000);
  fs.utimesSync(logPath, oldLogTime, oldLogTime);
  assert.deepEqual(
    readPhysicalTestmanagerdControlSessionStall({
      device: IOS_DEVICE,
      derivedPath,
      launchedAtMs: now - 1_000,
    }),
    { stalled: false },
  );
});

test('readPhysicalTestmanagerdControlSessionStall ignores replied control sessions and other devices', () => {
  const derivedPath = mkdtempForTestSync('agent-device-testmanagerd-healthy-');
  const now = Date.now();
  writeXcresultTestmanagerdLog({
    derivedPath,
    bundleName: 'Test-AgentDeviceRunner-older.xcresult',
    deviceDirName: `Baek_${IOS_DEVICE.id}`,
    content: STALLED_TESTMANAGERD_LOG,
    mtimeMs: now - 2_000,
  });
  writeXcresultTestmanagerdLog({
    derivedPath,
    bundleName: 'Test-AgentDeviceRunner-newer.xcresult',
    deviceDirName: `Baek_${IOS_DEVICE.id}`,
    content: HEALTHY_TESTMANAGERD_LOG,
    mtimeMs: now,
  });
  assert.deepEqual(
    readPhysicalTestmanagerdControlSessionStall({
      device: IOS_DEVICE,
      derivedPath,
      launchedAtMs: now - 5_000,
    }),
    { stalled: false },
  );

  const otherDerived = mkdtempForTestSync('agent-device-testmanagerd-other-');
  writeXcresultTestmanagerdLog({
    derivedPath: otherDerived,
    bundleName: 'Test-AgentDeviceRunner-other.xcresult',
    deviceDirName: 'OtherPhone_different-udid',
    content: STALLED_TESTMANAGERD_LOG,
    mtimeMs: now,
  });
  assert.deepEqual(
    readPhysicalTestmanagerdControlSessionStall({
      device: IOS_DEVICE,
      derivedPath: otherDerived,
      launchedAtMs: now - 1_000,
    }),
    { stalled: false },
  );
});

test('waitForRunner connect timeout publishes non-retryable testmanagerd_control_session_stalled on physical device', async () => {
  const derivedPath = mkdtempForTestSync('agent-device-testmanagerd-wait-');
  const now = Date.now();
  const expectedLogPath = writeXcresultTestmanagerdLog({
    derivedPath,
    bundleName: 'Test-AgentDeviceRunner-2026.12.27_14-23-52--0800.xcresult',
    deviceDirName: `Baek_${IOS_DEVICE.id}`,
    content: STALLED_TESTMANAGERD_LOG,
    mtimeMs: now,
  });

  const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
  vi.stubGlobal('fetch', fetchMock);

  const session: RunnerConnectionSession = {
    device: IOS_DEVICE,
    state: 'starting',
    runnerLogPath: path.join(derivedPath, 'runner.log'),
    launchedAtMs: now - 500,
    xctestrunArtifact: {
      xctestrunPath: path.join(derivedPath, 'AgentDeviceRunner.xctestrun'),
      derived: derivedPath,
      artifact: 'valid',
      buildMs: 0,
      xctestrunPathSource: 'manifest',
      cache: 'external',
    },
    launch: {
      exited: false,
      finished: new Promise<void>(() => {}),
      output: Promise.resolve(),
      isRunning: () => true,
      waitForExit: async () => false,
      terminate: async () => {},
      cleanup: async () => {},
      readLogTail: () => 'Command line invocation:\n  xcodebuild test-without-building\n',
      earlyExitError: async () => new AppError('COMMAND_FAILED', 'early exit'),
    },
  };

  let caught: unknown;
  await assert.rejects(
    () =>
      waitForRunner(
        IOS_DEVICE,
        { port: 50_741, token: 'test-token', http: { url: 'http://127.0.0.1:50741' } },
        { command: 'uptime', commandId: 'cmd-1' },
        session.runnerLogPath,
        40,
        session,
      ),
    (error: unknown) => {
      caught = error;
      return error instanceof AppError;
    },
  );

  assert.ok(caught instanceof AppError);
  assert.equal(
    caught.details?.reason,
    RUNNER_EXCHANGE_REASONS.testmanagerdControlSessionStalled.reason,
  );
  assert.equal(caught.details?.hint, RUNNER_TESTMANAGERD_CONTROL_SESSION_STALLED_HINT);
  assert.equal(caught.details?.testmanagerdLogPath, expectedLogPath);
  assert.equal(isRetryableRunnerError(caught), false);
  assert.equal(shouldRetryRunnerConnectError(caught), false);
  assert.equal(shouldRestartRunnerBeforeCommandSend(caught, { command: 'uptime' }), false);
  assert.equal(shouldRestartRunnerAfterReadinessPreflight(caught), false);
  assert.equal(shouldRebuildCachedRunnerArtifact(caught), false);
});

test('waitForRunner does not abort mid-handshake when testmanagerd.log has no reply yet before deadline', async () => {
  const derivedPath = mkdtempForTestSync('agent-device-testmanagerd-slow-ok-');
  const now = Date.now();
  writeXcresultTestmanagerdLog({
    derivedPath,
    bundleName: 'Test-AgentDeviceRunner-slow.xcresult',
    deviceDirName: `Baek_${IOS_DEVICE.id}`,
    content: STALLED_TESTMANAGERD_LOG,
    mtimeMs: now,
  });

  let attempts = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ ok: true, data: { uptimeMs: 123 } }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-agent-device-runner-auth': 'required',
        },
      });
    }),
  );

  const session: RunnerConnectionSession = {
    device: IOS_DEVICE,
    state: 'starting',
    runnerLogPath: path.join(derivedPath, 'runner.log'),
    launchedAtMs: now - 500,
    xctestrunArtifact: {
      xctestrunPath: path.join(derivedPath, 'AgentDeviceRunner.xctestrun'),
      derived: derivedPath,
      artifact: 'valid',
      buildMs: 0,
      xctestrunPathSource: 'manifest',
      cache: 'external',
    },
    launch: {
      exited: false,
      finished: new Promise<void>(() => {}),
      output: Promise.resolve(),
      isRunning: () => true,
      waitForExit: async () => false,
      terminate: async () => {},
      cleanup: async () => {},
      readLogTail: () => 'Command line invocation:\n  xcodebuild test-without-building\n',
      earlyExitError: async () => new AppError('COMMAND_FAILED', 'early exit'),
    },
  };

  const response = await waitForRunner(
    IOS_DEVICE,
    { port: 50_741, token: 'test-token', http: { url: 'http://127.0.0.1:50741' } },
    { command: 'uptime', commandId: 'cmd-slow-ok' },
    session.runnerLogPath,
    3_000,
    session,
  );
  assert.equal(response.status, 200);
  assert.equal(attempts, 2);
});
