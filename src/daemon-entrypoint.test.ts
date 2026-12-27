import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { KNOWN_APP_ERROR_CODES } from '@agent-device/kernel/errors';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { readRegisteredDaemonIdentity } from '@agent-device/daemon-contracts/daemon-registration';
import { startDaemonRuntime, type DaemonRuntimeController } from '@agent-device/daemon';
import { createDaemonRuntimeDeps } from './daemon-composition.ts';
import { runCmdBackground } from '@agent-device/host-kit/command';
import {
  createOwnedProcessRecordStore,
  isProcessAlive,
  readProcessCommand,
  readProcessStartTime,
  waitForProcessExit,
} from '@agent-device/host-kit/process';
import { createDurableResourceEnvelope } from '@agent-device/capture-kit';
import { screenRecordingDurableResource } from '@agent-device/capture-kit/screen-recording-session-resource';

import {
  mkdtempForTestSync,
  waitForHttpOk,
  createTestHostEnvironment,
} from '@agent-device/test-kit';

type DaemonInfoFile = {
  httpPort?: number;
  transport?: string;
  token?: string;
  pid?: number;
};

function waitForStdoutLine(
  stream: NodeJS.ReadableStream | null,
  pattern: RegExp,
  timeoutMs: number,
): Promise<string> {
  if (!stream) {
    return Promise.reject(new Error('Expected daemon stdout stream.'));
  }
  stream.setEncoding('utf8');
  let buffer = '';
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for daemon stdout line matching ${pattern}.`));
    }, timeoutMs);
    const onData = (chunk: string) => {
      buffer += chunk;
      const line = buffer
        .split('\n')
        .map((entry) => entry.trim())
        .find((entry) => pattern.test(entry));
      if (!line) return;
      cleanup();
      resolve(line);
    };
    const onError = (error: unknown) => {
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const cleanup = () => {
      clearTimeout(timeout);
      stream.off('data', onData);
      stream.off('error', onError);
    };
    stream.on('data', onData);
    stream.on('error', onError);
  });
}

test('daemon runtime starts HTTP transport in-process and shuts down cleanly', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-runtime-');
  const paths = resolveDaemonPaths(stateDir);
  const stdout: string[] = [];
  const stderr: string[] = [];

  try {
    const runtime = await startDaemonRuntime({
      composeDeps: createDaemonRuntimeDeps,
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        },
      }),
      stderr: { write: (chunk) => stderr.push(chunk) },
      stdout: { write: (chunk) => stdout.push(chunk) },
    });

    assert.notEqual(runtime, null);
    assert.equal(typeof runtime?.httpPort, 'number');
    assert.equal(runtime?.socketPort, undefined);
    assert.match(stdout.join(''), /^AGENT_DEVICE_DAEMON_HTTP_PORT=\d+\n$/);
    assert.deepEqual(stderr, []);

    const info = JSON.parse(fs.readFileSync(paths.infoPath, 'utf8')) as DaemonInfoFile;
    assert.equal(info.httpPort, runtime?.httpPort);
    assert.equal(info.transport, 'http');
    assert.equal(info.token, runtime?.token);
    assert.ok(fs.existsSync(paths.lockPath), 'daemon lock should be held while runtime is active');

    await waitForHttpOk(`http://127.0.0.1:${runtime?.httpPort}/health`, 2_000);
    await runtime?.close();
    assert.equal(fs.existsSync(paths.infoPath), false);
    assert.equal(fs.existsSync(paths.lockPath), false);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('daemon runtime publishes dual transport metadata', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-runtime-dual-');
  const paths = resolveDaemonPaths(stateDir);
  const stdout: string[] = [];

  try {
    const runtime = await startDaemonRuntime({
      composeDeps: createDaemonRuntimeDeps,
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'dual',
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: (chunk) => stdout.push(chunk) },
    });

    assert.notEqual(runtime, null);
    assert.equal(typeof runtime?.httpPort, 'number');
    assert.equal(typeof runtime?.socketPort, 'number');
    assert.match(stdout.join(''), /AGENT_DEVICE_DAEMON_PORT=\d+/);
    assert.match(stdout.join(''), /AGENT_DEVICE_DAEMON_HTTP_PORT=\d+/);

    const info = JSON.parse(fs.readFileSync(paths.infoPath, 'utf8')) as DaemonInfoFile;
    assert.equal(info.httpPort, runtime?.httpPort);
    assert.equal(info.transport, 'dual');

    await waitForHttpOk(`http://127.0.0.1:${runtime?.httpPort}/health`, 2_000);
    await runtime?.close();
    assert.equal(fs.existsSync(paths.infoPath), false);
    assert.equal(fs.existsSync(paths.lockPath), false);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('daemon rejects unowned cloud artifacts over RPC', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-provider-');
  let runtime: DaemonRuntimeController | null = null;

  try {
    runtime = await startDaemonRuntime({
      composeDeps: createDaemonRuntimeDeps,
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: () => {} },
    });
    assert.ok(runtime?.httpPort);

    const response = await fetch(`http://127.0.0.1:${runtime.httpPort}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'cloud-artifacts',
        method: 'agent_device.command',
        params: {
          token: runtime.token,
          session: 'default',
          command: 'artifacts',
          positionals: [],
          flags: { provider: 'aws-device-farm', providerSessionId: 'wd-1' },
        },
      }),
    });
    const body = (await response.json()) as {
      error?: { code?: number; message?: string; data?: { code?: string; details?: unknown } };
    };

    assert.equal(response.status, 401);
    assert.equal(body.error?.code, -32000);
    assert.equal(body.error?.data?.code, 'UNAUTHORIZED');
    assert.deepEqual(body.error?.data?.details, { reason: 'PROVIDER_SESSION_NOT_OWNED' });
  } finally {
    await runtime?.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('daemon entrypoint publishes HTTP metadata and cleans up on shutdown', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-entrypoint-');
  const paths = resolveDaemonPaths(stateDir);
  const daemon = runCmdBackground(
    process.execPath,
    ['--experimental-strip-types', 'src/daemon.ts'],
    {
      env: {
        ...process.env,
        AGENT_DEVICE_STATE_DIR: stateDir,
        AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
      },
      allowFailure: true,
    },
  );
  const pid = daemon.child.pid;
  assert.ok(pid, 'daemon process should have a pid');

  try {
    const portLine = await waitForStdoutLine(
      daemon.child.stdout,
      /^AGENT_DEVICE_DAEMON_HTTP_PORT=\d+$/,
      5_000,
    );
    const httpPort = Number(portLine.split('=')[1]);
    const info = JSON.parse(fs.readFileSync(paths.infoPath, 'utf8')) as DaemonInfoFile;

    assert.equal(info.httpPort, httpPort);
    assert.equal(info.pid, pid);
    assert.equal(typeof info.token, 'string');
    assert.ok(fs.existsSync(paths.lockPath), 'daemon lock should be held while running');

    await waitForHttpOk(`http://127.0.0.1:${httpPort}/health`, 2_000);

    daemon.child.kill('SIGTERM');
    const exited = await waitForProcessExit(pid, 5_000);
    assert.equal(exited, true);
    // A clean signal close exits 0 and writes no unfinished-work line.
    const closed = await daemon.wait;
    assert.equal(closed.exitCode, 0);
    assert.equal(closed.stderr, '');
    assert.equal(fs.existsSync(paths.infoPath), false);
    assert.equal(fs.existsSync(paths.lockPath), false);
  } finally {
    if (isProcessAlive(pid)) {
      daemon.child.kill('SIGKILL');
      await waitForProcessExit(pid, 2_000);
    }
    await daemon.wait.catch(() => {});
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('daemon entrypoint prints the recovery of a startup its reclaim guard refused', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-guard-refused-');
  fs.writeFileSync(path.join(stateDir, 'daemon.reclaim.lock'), '');
  const daemon = runCmdBackground(
    process.execPath,
    ['--experimental-strip-types', 'src/daemon.ts'],
    { env: { ...process.env, AGENT_DEVICE_STATE_DIR: stateDir }, allowFailure: true },
  );
  const { exitCode, stderr } = await daemon.wait;

  assert.equal(exitCode, 75);
  assert.ok(
    stderr.includes(
      `Daemon error: Daemon registration busy.\nStartup was refused by a standing daemon.reclaim.lock in ${stateDir}.`,
    ),
    stderr,
  );
});

test('daemon entrypoint omits the removal hint when its guard release fails', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-guard-release-');
  const script = `
    import fs from 'node:fs';
    import path from 'node:path';
    const guard = path.join(process.env.AGENT_DEVICE_STATE_DIR, 'daemon.reclaim.lock');
    const unlink = fs.unlinkSync;
    fs.unlinkSync = (file) => {
      if (file === guard) throw Object.assign(new Error('unlink refused'), { code: 'EPERM' });
      unlink(file);
    };
    await import('./src/daemon.ts');
  `;
  const daemon = runCmdBackground(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '--eval', script],
    { env: { ...process.env, AGENT_DEVICE_STATE_DIR: stateDir }, allowFailure: true },
  );
  const { exitCode, stderr } = await daemon.wait;

  assert.equal(exitCode, 1);
  assert.equal(
    stderr.trim(),
    'Daemon error: Process lock mutation guard release could not be confirmed.',
  );
});

test('daemon entrypoint reaps itself when idle: exits cleanly, releases its registration and writes nothing unfinished', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-entrypoint-idle-');
  const paths = resolveDaemonPaths(stateDir);
  const daemon = runCmdBackground(
    process.execPath,
    ['--experimental-strip-types', 'src/daemon.ts'],
    {
      env: {
        ...process.env,
        AGENT_DEVICE_STATE_DIR: stateDir,
        AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '300',
      },
      allowFailure: true,
    },
  );
  const pid = daemon.child.pid;
  assert.ok(pid, 'daemon process should have a pid');

  try {
    // Nothing ever talks to it, so the idle reap, not a signal, is what closes it.
    const result = await daemon.wait;

    try {
      assert.equal(result.exitCode, 0);
      assert.equal(result.stderr, '');
      assert.equal(fs.existsSync(paths.infoPath), false);
      assert.equal(fs.existsSync(paths.lockPath), false);
    } catch (error) {
      let diagnostics: { phase: string; reason?: string; code?: string }[] | 'unavailable';
      try {
        diagnostics = fs
          .readFileSync(paths.logPath, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                phase: string;
                data?: { reason?: unknown; error?: { code?: unknown } };
              },
          )
          .filter(
            ({ phase }) =>
              phase === 'daemon_info_removal_declined' ||
              phase === 'daemon_registration_finish_failed',
          )
          .map(({ phase, data }) => ({
            phase,
            reason: ['retained', 'replaced', 'unproven', 'unreadable', 'ownerless'].find(
              (reason) => reason === data?.reason,
            ),
            code: KNOWN_APP_ERROR_CODES.find((code) => code === data?.error?.code),
          }));
      } catch {
        diagnostics = 'unavailable';
      }
      if (error instanceof Error) {
        error.message += `\nRegistration cleanup evidence: ${JSON.stringify({
          identity: readRegisteredDaemonIdentity(paths.infoPath),
          infoExists: fs.existsSync(paths.infoPath),
          lockExists: fs.existsSync(paths.lockPath),
          diagnostics,
        })}`;
      }
      throw error;
    }
  } finally {
    if (isProcessAlive(pid)) {
      daemon.child.kill('SIGKILL');
      await waitForProcessExit(pid, 2_000);
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('daemon runtime records startup device-claim reconciliation in daemon.log', async () => {
  // Regression: reconciliation ran before publishDaemonInfo, which truncates
  // daemon.log — so the event was written and then wiped, leaving nothing in
  // the log users are told to inspect. Asserted against a real runtime start
  // rather than reconciliation in isolation, since the ordering is the bug.
  const stateDir = mkdtempForTestSync('agent-device-daemon-prune-log-');
  const claimsDir = mkdtempForTestSync('agent-device-daemon-prune-claims-');
  const paths = resolveDaemonPaths(stateDir);
  const deviceKey = 'local:android:none:prune-log';

  try {
    fs.writeFileSync(
      path.join(claimsDir, `${crypto.createHash('sha256').update(deviceKey).digest('hex')}.json`),
      JSON.stringify({
        schemaVersion: 1,
        deviceKey,
        device: { platform: 'android', id: 'prune-log', name: 'Prune Log', kind: 'emulator' },
        session: 'dead-session',
        workspace: '/worktrees/dead',
        stateDir: process.cwd(),
        ownerPid: 999_999_999,
        ownerStartTime: 'old-start-time',
        ownerToken: 'dead-token',
        createdAtMs: 1,
        updatedAtMs: 1,
      }),
    );

    const runtime = await startDaemonRuntime({
      composeDeps: createDaemonRuntimeDeps,
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
          AGENT_DEVICE_CLAIMS_DIR: claimsDir,
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: () => {} },
    });

    assert.notEqual(runtime, null);
    assert.deepEqual(fs.readdirSync(claimsDir), [], 'the dead claim should be reconciled');

    const log = fs.readFileSync(paths.logPath, 'utf8');
    assert.match(log, /"phase":"device_claim_reconcile"/);
    assert.match(log, /"reconciled":1/);

    await runtime?.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(claimsDir, { recursive: true, force: true });
  }
});

test('startup sweep settles a foreign dead owner without touching a live same-named session', async () => {
  // #2168: the sweep must compose recovery from the STALE CLAIM's state dir.
  // With the daemon-gateway (caller-scoped) reconciler this test goes red: the
  // foreign recording cleanup clears session "shared" in THIS daemon's store,
  // deleting the live record planted below, and leaves the foreign one behind.
  const daemonStateDir = mkdtempForTestSync('agent-device-daemon-sweep-scope-');
  const foreignStateDir = mkdtempForTestSync('agent-device-daemon-sweep-foreign-');
  const claimsDir = mkdtempForTestSync('agent-device-daemon-sweep-claims-');
  const deviceId = 'sweep-scope-udid';
  const deviceKey = `local:apple:ios:${deviceId}`;

  const sessionStoreFor = (stateDir: string) => {
    const paths = resolveDaemonPaths(stateDir);
    return createOwnedProcessRecordStore({
      stateDir: paths.baseDir,
      sessionsDir: paths.sessionsDir,
      resolveSessionDir: (sessionId) => path.join(paths.sessionsDir, sessionId),
    });
  };

  // The dead owner's recorded recorder, still running as an orphan: recovery
  // must find it owned-alive so it takes the descriptor-cleanup path, which
  // terminates it and clears the owner's process record — through whichever
  // owned-process store the sweep composed. A plain sleeper with its real
  // observed command and start time satisfies the exact-identity match.
  const orphanRecorder = spawn('sleep', ['120'], { stdio: 'ignore' });
  await new Promise((resolve) => orphanRecorder.once('spawn', resolve));
  const orphanPid = orphanRecorder.pid;
  assert.ok(orphanPid);
  const orphanMarker = {
    pid: orphanPid,
    startTime: readProcessStartTime(orphanPid) ?? '',
    command: readProcessCommand(orphanPid) ?? '',
  };
  assert.ok(orphanMarker.startTime.length > 0 && orphanMarker.command.length > 0);
  let runtime: DaemonRuntimeController | null = null;

  try {
    const foreignSessionDir = path.join(resolveDaemonPaths(foreignStateDir).sessionsDir, 'shared');
    const resourcePath = screenRecordingDurableResource.store.resolvePath(foreignSessionDir);
    screenRecordingDurableResource.store.write(
      resourcePath,
      createDurableResourceEnvelope({
        resourceKind: 'screen-recording',
        sessionId: 'shared',
        device: { id: deviceId, family: 'apple', appleOs: 'ios', kind: 'simulator' },
        owner: { kind: 'local-family', family: 'apple' },
        fence: { token: 'sweep-fence', generation: 1 },
        lifecycle: 'open',
        descriptor: {
          version: 1,
          body: {
            backend: 'simctl',
            outputPath: path.join(foreignSessionDir, 'recording.mp4'),
            processes: [orphanMarker],
          },
        },
      }),
    );
    sessionStoreFor(foreignStateDir).replace({ kind: 'session', sessionId: 'shared' }, [
      { ...orphanMarker, purpose: 'simctl-screen-recording' },
    ]);
    // The live same-named session in THIS daemon's state dir. The purpose is
    // outside the startup reaper's selection, so only a wrong-store recovery
    // clear can remove it.
    sessionStoreFor(daemonStateDir).replace({ kind: 'session', sessionId: 'shared' }, [
      { pid: process.pid, startTime: 'live-marker', command: 'live-probe', purpose: 'test-probe' },
    ]);
    const liveRecordPath = path.join(
      resolveDaemonPaths(daemonStateDir).sessionsDir,
      'shared',
      'owned-processes.json',
    );
    const liveRecordBefore = fs.readFileSync(liveRecordPath, 'utf8');
    fs.writeFileSync(
      path.join(claimsDir, `${crypto.createHash('sha256').update(deviceKey).digest('hex')}.json`),
      JSON.stringify({
        schemaVersion: 1,
        deviceKey,
        device: { platform: 'ios', id: deviceId, name: 'Sweep Scope iPhone', kind: 'simulator' },
        session: 'shared',
        workspace: '/worktrees/dead',
        stateDir: foreignStateDir,
        ownerPid: 999_999_999,
        ownerStartTime: 'old-start-time',
        ownerToken: 'sweep-scope-token',
        createdAtMs: 1,
        updatedAtMs: 1,
      }),
    );

    runtime = await startDaemonRuntime({
      composeDeps: createDaemonRuntimeDeps,
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: daemonStateDir,
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
          AGENT_DEVICE_CLAIMS_DIR: claimsDir,
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: () => {} },
    });
    assert.notEqual(runtime, null);

    assert.deepEqual(fs.readdirSync(claimsDir), [], 'the foreign dead claim should be reconciled');
    const settled = screenRecordingDurableResource.store.read(resourcePath);
    assert.equal(settled.status, 'decoded');
    if (settled.status === 'decoded') {
      assert.equal(settled.envelope.lifecycle, 'completed');
    }
    assert.equal(
      fs.existsSync(path.join(foreignSessionDir, 'owned-processes.json')),
      false,
      "the dead owner's process record should be cleared in the OWNER's state dir",
    );
    assert.equal(
      fs.readFileSync(liveRecordPath, 'utf8'),
      liveRecordBefore,
      "the live same-named session's process record must stay byte-identical",
    );

    assert.equal(
      isProcessAlive(orphanPid),
      false,
      "the dead owner's orphaned recorder should be terminated by recovery",
    );
  } finally {
    await runtime?.close().catch(() => {});
    try {
      orphanRecorder.kill('SIGKILL');
    } catch {}
    fs.rmSync(daemonStateDir, { recursive: true, force: true });
    fs.rmSync(foreignStateDir, { recursive: true, force: true });
    fs.rmSync(claimsDir, { recursive: true, force: true });
  }
});

const registrationOwnerUrl = import.meta
  .resolve('@agent-device/daemon-contracts/daemon-registration-owner');
const daemonResolutionUrl = import.meta.resolve('@agent-device/daemon-contracts/daemon-resolution');
const daemonSourceEntry = path.resolve('src/daemon.ts');

// The test daemons reap themselves when idle, so the worker never has to signal the launcher's
// child (a grandchild of the worker, which the hermetic signal guard refuses).
const TEST_DAEMON_IDLE_TIMEOUT_MS = '2500';

/** A launcher process that starts the real daemon entry through the production launch path. */
function writeLauncherScript(scriptDir: string, stateDir: string, onPhase: string): string {
  const entry = path.join(scriptDir, 'launcher.mjs');
  fs.writeFileSync(
    entry,
    `import { launchDaemonProcess } from ${JSON.stringify(registrationOwnerUrl)};
import { resolveDaemonPaths } from ${JSON.stringify(daemonResolutionUrl)};
const paths = resolveDaemonPaths(${JSON.stringify(stateDir)});
const launch = launchDaemonProcess({
  paths,
  args: ['--experimental-strip-types', ${JSON.stringify(daemonSourceEntry)}],
  serverMode: 'http',
  env: { ...process.env, AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: ${JSON.stringify(TEST_DAEMON_IDLE_TIMEOUT_MS)} },
  cwd: ${JSON.stringify(process.cwd())},
});
console.log('child-pid ' + launch.pid);
${onPhase}
`,
  );
  return entry;
}

async function readPublishedInfo(paths: { infoPath: string }): Promise<DaemonInfoFile | null> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (fs.existsSync(paths.infoPath)) {
      try {
        const info = JSON.parse(fs.readFileSync(paths.infoPath, 'utf8')) as DaemonInfoFile;
        if (typeof info.pid === 'number') return info;
      } catch {
        // A partially written record is retried.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

test('a detached launch reports every startup phase to its launcher, and the channel holds neither process alive', async () => {
  const stateDir = mkdtempForTestSync('agent-device-launch-channel-');
  const paths = resolveDaemonPaths(stateDir);
  const outsideDir = mkdtempForTestSync('agent-device-launch-channel-outside-');
  const outside = path.join(outsideDir, 'outside.jsonl');
  const outsideContent = 'outside\n';
  fs.writeFileSync(outside, outsideContent);
  // A link named like the marker files the old design appended to: a full start must never
  // follow, modify or remove it.
  const planted = path.join(paths.baseDir, 'daemon-startup-phases-424242.jsonl');
  fs.symlinkSync(outside, planted);
  const scriptDir = mkdtempForTestSync('agent-device-launch-channel-script-');
  const entry = writeLauncherScript(
    scriptDir,
    stateDir,
    `const keepAlive = setTimeout(() => {}, 60_000);
launch.channel?.onMessage((message) => {
  console.log('phase ' + JSON.stringify(message));
  if (message?.phase === 'registered') clearTimeout(keepAlive);
});
`,
  );
  const launcher = runCmdBackground(process.execPath, ['--experimental-strip-types', entry], {
    allowFailure: true,
  });
  const launcherPid = launcher.child.pid;
  assert.ok(launcherPid);
  let stdout = '';
  launcher.child.stdout?.setEncoding('utf8');
  launcher.child.stdout?.on('data', (chunk) => (stdout += chunk));
  let daemonPid: number | undefined;
  try {
    // The launcher exits on its own once `registered` arrived: the unref'd channel holds it no longer.
    assert.equal(
      await waitForProcessExit(launcherPid, 60_000),
      true,
      'the launcher must exit by itself',
    );
    const launcherResult = await launcher.wait;
    assert.equal(launcherResult.exitCode, 0);
    const lines = stdout.split('\n').filter(Boolean);
    daemonPid = Number(
      lines.find((line) => line.startsWith('child-pid '))?.slice('child-pid '.length),
    );
    assert.ok(daemonPid, 'the launcher must have reported its child pid');
    const messages = lines
      .filter((line) => line.startsWith('phase '))
      .map((line) => JSON.parse(line.slice('phase '.length)) as { phase?: unknown });
    assert.deepEqual(
      messages.map((message) => message.phase),
      [
        'modules-loaded',
        'composition-loaded',
        'lock-acquired',
        'recovery-finished',
        'listening',
        'registered',
      ],
      'every startup phase must reach the launcher over the channel, in order',
    );
    // The daemon registered and serves.
    const info = await readPublishedInfo(paths);
    assert.ok(info, 'the daemon must publish its registration');
    assert.equal(info.pid, daemonPid);
    await waitForHttpOk(`http://127.0.0.1:${info.httpPort}/health`, 10_000);
    // The planted marker-named symlink was never followed, modified or removed.
    assert.equal(fs.readFileSync(outside, 'utf8'), outsideContent);
    assert.equal(fs.lstatSync(planted).isSymbolicLink(), true);
    assert.deepEqual(
      fs.readdirSync(paths.baseDir).filter((e) => e.startsWith('daemon-startup-phases')),
      [path.basename(planted)],
      'the only marker-named entry is the planted one; the start added none',
    );
    // The daemon keeps serving after its launcher is gone; it reaps itself once idle, so the
    // test run's teardown finds no live process holding the state dir.
  } finally {
    await launcher.wait.catch(() => {});
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(scriptDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('a daemon whose launcher dies mid-startup finishes startup and serves', async () => {
  const stateDir = mkdtempForTestSync('agent-device-launch-orphan-');
  const paths = resolveDaemonPaths(stateDir);
  const scriptDir = mkdtempForTestSync('agent-device-launch-orphan-script-');
  const entry = writeLauncherScript(
    scriptDir,
    stateDir,
    `const keepAlive = setTimeout(() => {}, 30_000);
launch.channel?.onMessage((message) => {
  console.log('phase ' + JSON.stringify(message));
  if (message?.phase === 'modules-loaded') process.kill(process.pid, 'SIGKILL');
});
`,
  );
  const launcher = runCmdBackground(process.execPath, ['--experimental-strip-types', entry], {
    allowFailure: true,
  });
  const launcherPid = launcher.child.pid;
  assert.ok(launcherPid);
  try {
    // The launcher dies on the first phase report, mid-startup.
    assert.equal(await waitForProcessExit(launcherPid, 30_000), true, 'the launcher must die');
    const launcherResult = await launcher.wait;
    assert.notEqual(launcherResult.exitCode, 0, 'the launcher was killed by its own signal');
    // The orphaned daemon still finishes startup: it registers and serves.
    const info = await readPublishedInfo(paths);
    assert.ok(info, 'the orphaned daemon must publish its registration without its launcher');
    assert.ok(info.pid);
    await waitForHttpOk(`http://127.0.0.1:${info.httpPort}/health`, 10_000);
    // A failed phase send never crashed it: at most the one allowed stderr line reached the log,
    // and no fatal daemon error was written.
    const log = fs.readFileSync(paths.logPath, 'utf8');
    const failedReports = log
      .split('\n')
      .filter((line) => line.includes('Daemon startup phase report failed'));
    assert.ok(
      failedReports.length <= 1,
      `at most one failed-send line, got ${failedReports.length}`,
    );
    assert.equal(log.includes('Daemon error:'), false, 'no failed send may become a daemon error');
    // It stays serving until its idle reap; teardown then finds no live process on the state dir.
  } finally {
    await launcher.wait.catch(() => {});
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(scriptDir, { recursive: true, force: true });
  }
});
