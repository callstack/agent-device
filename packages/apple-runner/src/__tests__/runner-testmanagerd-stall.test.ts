import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { IOS_DEVICE, IOS_SIMULATOR, MACOS_DEVICE } from './device-fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.ts';
import { readPhysicalTestmanagerdLog } from '../runner-testmanagerd-stall.ts';
import {
  classifyRunnerStartupFailure,
  RUNNER_STARTUP_FAILURE_REASONS,
  shouldRebuildCachedRunnerArtifact,
  shouldRestartRunnerBeforeCommandSend,
  shouldRetryRunnerConnectError,
} from '../runner-error-classification.ts';
import type { LocalRunnerLaunchResources } from '../runner-disposal.ts';
import { waitForRunner, type RunnerConnectionSession } from '../runner-startup-transport.ts';

const EXPECTED_HINT =
  'Check the phone for a UI Automation prompt and retry. Reboot the phone if it happens again.';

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

function makePhysicalSession(derivedPath: string, createdAtMs: number): RunnerConnectionSession {
  const local = { lease: { createdAtMs } } as unknown as LocalRunnerLaunchResources;
  return {
    device: IOS_DEVICE,
    state: 'starting',
    runnerLogPath: path.join(derivedPath, 'runner.log'),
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
      local,
    },
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('classifyRunnerStartupFailure matches stalled testmanagerd.log and rejects replied logs', () => {
  const stalled = classifyRunnerStartupFailure(
    new AppError('COMMAND_FAILED', 'Runner did not accept connection', {
      stderr: STALLED_TESTMANAGERD_LOG,
    }),
  );
  assert.equal(stalled.matched, true);
  assert.equal(
    stalled.reason,
    RUNNER_STARTUP_FAILURE_REASONS.testmanagerdControlSessionStalled.reason,
  );
  assert.equal(stalled.hint, EXPECTED_HINT);
  assert.ok(stalled.messageSuffix);

  const healthy = classifyRunnerStartupFailure(
    new AppError('COMMAND_FAILED', 'Runner did not accept connection', {
      stderr: HEALTHY_TESTMANAGERD_LOG,
    }),
  );
  assert.equal(healthy.matched, false);
  assert.equal(healthy.reason, RUNNER_STARTUP_FAILURE_REASONS.buildFailedUnclassified.reason);

  const partial = classifyRunnerStartupFailure(
    new AppError('COMMAND_FAILED', 'Runner did not accept connection', {
      stderr: 'Successfully connected to testmanagerd\n',
    }),
  );
  assert.equal(partial.matched, false);
});

test('readPhysicalTestmanagerdLog respects launch boundary, device filter, and log mtime', () => {
  const derivedPath = mkdtempForTestSync('agent-device-testmanagerd-log-');
  const now = Date.now();
  const logPath = writeXcresultTestmanagerdLog({
    derivedPath,
    bundleName: 'Test-AgentDeviceRunner-2026.12.27_14-23-52--0800.xcresult',
    deviceDirName: `Baek_${IOS_DEVICE.id}`,
    content: STALLED_TESTMANAGERD_LOG,
    mtimeMs: now,
  });

  assert.deepEqual(
    readPhysicalTestmanagerdLog({ device: IOS_DEVICE, derivedPath, launchedAtMs: now - 1_000 }),
    { logPath, text: STALLED_TESTMANAGERD_LOG },
  );

  // Older bundles, missing launch timestamps, non-iOS/iPadOS devices, and stale logs are ignored.
  assert.equal(
    readPhysicalTestmanagerdLog({ device: IOS_DEVICE, derivedPath, launchedAtMs: now + 60_000 }),
    undefined,
  );
  assert.equal(
    readPhysicalTestmanagerdLog({ device: IOS_DEVICE, derivedPath, launchedAtMs: undefined }),
    undefined,
  );
  assert.equal(
    readPhysicalTestmanagerdLog({ device: IOS_SIMULATOR, derivedPath, launchedAtMs: now - 1_000 }),
    undefined,
  );
  assert.equal(
    readPhysicalTestmanagerdLog({ device: MACOS_DEVICE, derivedPath, launchedAtMs: now - 1_000 }),
    undefined,
  );
  assert.equal(
    readPhysicalTestmanagerdLog({
      device: { ...IOS_DEVICE, appleOs: 'tvos', target: 'tv' },
      derivedPath,
      launchedAtMs: now - 1_000,
    }),
    undefined,
  );

  const oldLogTime = new Date(now - 120_000);
  fs.utimesSync(logPath, oldLogTime, oldLogTime);
  assert.equal(
    readPhysicalTestmanagerdLog({ device: IOS_DEVICE, derivedPath, launchedAtMs: now - 1_000 }),
    undefined,
  );
});

test('waitForRunner connect timeout publishes reason and hint on stalled log while keeping retries enabled', async () => {
  const derivedPath = mkdtempForTestSync('agent-device-testmanagerd-wait-');
  const now = Date.now();
  const expectedLogPath = writeXcresultTestmanagerdLog({
    derivedPath,
    bundleName: 'Test-AgentDeviceRunner-2026.12.27_14-23-52--0800.xcresult',
    deviceDirName: `Baek_${IOS_DEVICE.id}`,
    content: STALLED_TESTMANAGERD_LOG,
    mtimeMs: now,
  });

  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
  const session = makePhysicalSession(derivedPath, now - 500);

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
    RUNNER_STARTUP_FAILURE_REASONS.testmanagerdControlSessionStalled.reason,
  );
  assert.equal(caught.details?.hint, EXPECTED_HINT);
  assert.equal(caught.details?.testmanagerdLogPath, expectedLogPath);
  assert.equal(shouldRetryRunnerConnectError(caught), true);
  assert.equal(shouldRestartRunnerBeforeCommandSend(caught, { command: 'uptime' }), true);
  assert.equal(shouldRebuildCachedRunnerArtifact(caught), true);
});

test('waitForRunner connect timeout leaves generic connect reason when testmanagerd replied', async () => {
  const derivedPath = mkdtempForTestSync('agent-device-testmanagerd-healthy-wait-');
  const now = Date.now();
  writeXcresultTestmanagerdLog({
    derivedPath,
    bundleName: 'Test-AgentDeviceRunner-healthy.xcresult',
    deviceDirName: `Baek_${IOS_DEVICE.id}`,
    content: HEALTHY_TESTMANAGERD_LOG,
    mtimeMs: now,
  });

  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
  const session = makePhysicalSession(derivedPath, now - 500);

  let caught: unknown;
  await assert.rejects(
    () =>
      waitForRunner(
        IOS_DEVICE,
        { port: 50_741, token: 'test-token', http: { url: 'http://127.0.0.1:50741' } },
        { command: 'uptime', commandId: 'cmd-healthy' },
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
  assert.notEqual(
    caught.details?.reason,
    RUNNER_STARTUP_FAILURE_REASONS.testmanagerdControlSessionStalled.reason,
  );
  assert.equal(caught.details?.testmanagerdLogPath, undefined);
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

  const session = makePhysicalSession(derivedPath, now - 500);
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
