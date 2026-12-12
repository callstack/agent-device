import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { expect, test, vi } from 'vitest';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import {
  ANDROID_CONTENT_RECOVERY_REASONS,
  isUnreadableCaptureContentError,
} from '@agent-device/contracts/android-snapshot-quality';
import { throwDaemonError } from '@agent-device/kernel/errors';
import { splitRefGenerationSuffix } from '@agent-device/kernel/snapshot';
import {
  AppError,
  createAgentDeviceClient,
  formatPinnedRef,
  normalizeAgentDeviceError,
  startInProcessAgentDevice,
} from './index.ts';

test('an in-process host requires a private state directory', async () => {
  await expect(startInProcessAgentDevice({ stateDir: ' ' })).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    details: { hint: 'Pass an explicit stateDir to startInProcessAgentDevice({ stateDir }).' },
  });
});

test('an in-process SDK host owns its state without a listener or a discoverable daemon', async () => {
  const stateDir = mkdtempForTestSync('agent-device-in-process-');
  const { infoPath, lockPath, logPath } = resolveDaemonPaths(stateDir);
  fs.writeFileSync(logPath, 'old host log');
  const options = {
    stateDir,
    host: createTestHostEnvironment({
      env: {
        ...process.env,
        AGENT_DEVICE_DAEMON_SERVER_MODE: 'dual',
        AGENT_DEVICE_DAEMON_BASE_URL: 'https://unreachable.invalid',
      },
    }),
  };
  const listen = vi.spyOn(net.Server.prototype, 'listen');
  try {
    const host = await startInProcessAgentDevice(options);
    const client = host.createClient({ session: 'worker' });
    try {
      assert.equal(await client.sessions.stateDir(), stateDir);
      assert.deepEqual(await client.sessions.list(), []);
      assert.ok(fs.existsSync(lockPath));
      assert.ok(!fs.readFileSync(logPath, 'utf8').includes('old host log'));
      assert.ok(!fs.existsSync(infoPath));
      const other = createAgentDeviceClient({ stateDir, daemonBaseUrl: '' });
      await expect(other.sessions.list()).rejects.toMatchObject({
        details: { reason: 'daemon-not-running' },
      });
      await expect(client.sessions.list({ signal: AbortSignal.abort() })).rejects.toMatchObject({
        details: { reason: 'request_canceled', dispatched: 'no' },
      });
      await expect(startInProcessAgentDevice(options)).rejects.toMatchObject({
        details: { reason: 'daemon_registration_refused', status: 'busy' },
      });
      assert.equal(listen.mock.calls.length, 0);
    } finally {
      const closing = host.close();
      assert.equal(host.close(), closing);
      assert.equal((await closing).platformOwners, 'closed');
    }
    assert.ok(!fs.existsSync(lockPath));
    const next = await startInProcessAgentDevice(options);
    try {
      await expect(client.sessions.list()).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
        details: { reason: 'daemon_shutting_down' },
      });
      assert.deepEqual(await next.createClient().sessions.list(), []);
    } finally {
      await next.close();
    }
  } finally {
    listen.mockRestore();
  }
});

// Public-entry contract, through `./index.ts`: a client polling with `snapshot` classifies the
// error it caught after the daemon wire round trip, not the producer's in-process error.

test('the public SDK formats capture refs for the installed live-ref grammar', () => {
  const pinned = formatPinnedRef('@e4', 7);
  assert.equal(pinned, '@e4-s7');
  assert.deepEqual(splitRefGenerationSuffix(pinned), { base: '@e4', generation: 7 });
  assert.equal(formatPinnedRef('e4', 7), '@e4-s7');
});

function caughtAfterWire(thrown: AppError): unknown {
  try {
    throwDaemonError(normalizeAgentDeviceError(thrown));
  } catch (error) {
    return error;
  }
  return assert.fail('throwDaemonError returned');
}

test('an Android content verdict stays unreadable across the daemon wire', () => {
  for (const reason of ANDROID_CONTENT_RECOVERY_REASONS) {
    const verdict = new AppError('COMMAND_FAILED', 'insufficient app content', {
      androidSnapshotHelperFailureReason: reason,
      retriable: true,
    });

    assert.equal(isUnreadableCaptureContentError(caughtAfterWire(verdict)), true, reason);
  }
});

test('a retriable mechanism failure is not an unreadable capture', () => {
  const adbDrop = new AppError('COMMAND_FAILED', 'adb connection dropped', {
    reason: 'connection_dropped',
    retriable: true,
  });

  assert.equal(isUnreadableCaptureContentError(caughtAfterWire(adbDrop)), false);
});
