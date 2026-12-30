import { EventEmitter } from 'node:events';
import fs from 'node:fs';

import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';

const exec = vi.hoisted(() => ({ run: vi.fn() }));
const processIdentity = vi.hoisted(() => ({
  alive: true,
  command: 'adb -s emulator-5554 logcat --pid 123' as string | null,
  startTime: 'Sun Aug 9 22:00:00 2026' as string | null,
}));

vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmdBackground: exec.run,
}));
vi.mock('@agent-device/host-kit/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/process')>();
  const facts = () => ({
    startTime: processIdentity.startTime,
    command: processIdentity.command,
    zombie: processIdentity.alive ? false : null,
  });
  return {
    ...actual,
    isProcessAlive: () => processIdentity.alive,
    readProcessIdentityFacts: async () => facts(),
    // The escalation's signal ladder is host-kit's to prove; here it answers from the fixture
    // identity through the same identity rule.
    stopProcessAndConfirmExit: async (
      target: Parameters<typeof actual.stopProcessAndConfirmExit>[0],
    ) => {
      if (!processIdentity.alive) return { status: 'stopped' };
      const verdict = actual.judgeProcessIdentity(target.identity, facts());
      if (verdict === 'reassigned') return { status: 'stopped', reassigned: true };
      if (verdict !== 'ours') return { status: 'retained', reason: 'identity-unverified' };
      process.kill(target.pid, 'SIGTERM');
      return { status: 'stopped', signal: 'SIGTERM' };
    },
  };
});

import {
  createManagedAppLogProcesses,
  recoverLegacyAppLogMarkersAfterDaemonLock,
} from './platform-runtime-app-log-process.ts';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { appLogResourceStore } from '@agent-device/capture-kit/app-log-durable-resource';
import { createDurableResourceEnvelope } from '@agent-device/capture-kit';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';

const roots: string[] = [];

afterEach(() => {
  exec.run.mockReset();
  processIdentity.alive = true;
  processIdentity.command = 'adb -s emulator-5554 logcat --pid 123';
  processIdentity.startTime = 'Sun Aug 9 22:00:00 2026';
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('managed app-log process host', () => {
  test('starts an app-log command with its construction host even without an env overlay', async () => {
    const fixture = processFixture();
    await createManagedAppLogProcesses(fixture.sessionsDir, { ONLY_HOST_VALUE: 'host' }).start(
      fixture.request,
    );
    expect(exec.run).toHaveBeenCalledWith(
      'adb',
      ['logcat', '--pid', '123'],
      expect.objectContaining({ env: { ONLY_HOST_VALUE: 'host' } }),
    );
  });

  test('publishes a complete marker atomically and preserves invalid evidence', async () => {
    const fixture = processFixture();
    const processes = createManagedAppLogProcesses(fixture.sessionsDir, process.env);
    const running = await processes.start(fixture.request);
    expect(await processes.readMarker(fixture.markerPath)).toEqual({
      status: 'decoded',
      marker: {
        pid: 99,
        startTime: processIdentity.startTime,
        command: processIdentity.command,
      },
    });
    expect(fs.readdirSync(path.dirname(fixture.markerPath))).toEqual(['app-log.pid']);

    fs.writeFileSync(fixture.markerPath, '{torn');
    expect(await processes.readMarker(fixture.markerPath)).toMatchObject({ status: 'invalid' });
    expect(fs.existsSync(fixture.markerPath)).toBe(true);
    expect(running.marker).toBeDefined();
  });

  test('authorizes cleanup by exact process identity instead of command vocabulary', async () => {
    processIdentity.command = '/opt/acme/bin/device-output --stream session-1';
    const fixture = processFixture({ settled: true });
    const processes = createManagedAppLogProcesses(fixture.sessionsDir, process.env);

    const running = await processes.start(fixture.request);

    expect(running.marker).toEqual({
      pid: 99,
      startTime: processIdentity.startTime,
      command: processIdentity.command,
    });
    await expect(processes.inspect(running.marker!)).resolves.toBe('owned-alive');
  });

  test('rolls back start when process identity is incomplete', async () => {
    processIdentity.startTime = null;
    const fixture = processFixture({ settled: true });
    const write = Promise.withResolvers<void>();
    const started = createManagedAppLogProcesses(fixture.sessionsDir, process.env).start({
      ...fixture.request,
      output: { ...fixture.request.output, write: () => write.promise },
    });
    await Promise.resolve();
    fixture.child.stdout.write('queued');
    try {
      await expect(started).rejects.toThrow('complete ownership marker');
    } finally {
      write.resolve();
    }
    expect(fixture.child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(fs.existsSync(fixture.markerPath)).toBe(false);
  });

  test('rolls back a provider child that exposes no durable process identity', async () => {
    const fixture = processFixture({ settled: true });
    const child = Object.assign(new EventEmitter(), {
      exitCode: undefined,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    await expect(
      createManagedAppLogProcesses(fixture.sessionsDir, process.env, {
        launch: async () => ({
          child,
          wait: Promise.resolve({ stdout: '', stderr: '', exitCode: 0 }),
        }),
      }).start(fixture.request),
    ).rejects.toThrow('complete ownership marker');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(fs.existsSync(fixture.markerPath)).toBe(false);
  });

  test('forwards setup cancellation to a custom process launcher', async () => {
    const fixture = processFixture({ settled: true });
    const controller = new AbortController();
    const reason = new Error('provider launch cancelled');
    const launch = vi.fn(async (_command, signal) => {
      expect(signal).toBe(controller.signal);
      throw reason;
    });

    await expect(
      createManagedAppLogProcesses(fixture.sessionsDir, process.env, { launch }).start(
        fixture.request,
        controller.signal,
      ),
    ).rejects.toBe(reason);
    expect(launch).toHaveBeenCalledOnce();
  });

  test('refuses pre-existing marker evidence before spawning a replacement', async () => {
    const fixture = processFixture({ settled: true });
    fs.writeFileSync(fixture.markerPath, '{retained');
    await expect(
      createManagedAppLogProcesses(fixture.sessionsDir, process.env).start(fixture.request),
    ).rejects.toThrow('must be recovered before start');
    expect(exec.run).not.toHaveBeenCalled();
    expect(fs.readFileSync(fixture.markerPath, 'utf8')).toBe('{retained');
  });

  test('treats PID command reuse as ownership lost and never terminates it', async () => {
    const fixture = processFixture();
    const processes = createManagedAppLogProcesses(fixture.sessionsDir, process.env);
    const running = await processes.start(fixture.request);
    processIdentity.command = 'unrelated process';
    expect(await processes.inspect(running.marker!)).toBe('ownership-lost');
    expect(await processes.terminate(running.marker!)).toBe('ownership-lost');
    expect(fixture.child.kill).not.toHaveBeenCalled();
    expect(fs.existsSync(fixture.markerPath)).toBe(true);
  });

  test('handles output rejection immediately and fails the managed wait', async () => {
    const fixture = processFixture({ rejectOutput: true });
    const running = await createManagedAppLogProcesses(fixture.sessionsDir, process.env).start(
      fixture.request,
    );
    fixture.child.stdout.write('line\n');
    await vi.waitFor(() => expect(fixture.child.kill).toHaveBeenCalledWith('SIGKILL'));
    fixture.resolveWait();
    await expect(running.wait).rejects.toThrow('sink failed');
  });

  test('holds the marker until queued output drains after a rejected process wait', async () => {
    const fixture = processFixture();
    const processWait = Promise.withResolvers<never>();
    const write = Promise.withResolvers<void>();
    const writing = vi.fn(() => write.promise);
    const running = await createManagedAppLogProcesses(fixture.sessionsDir, process.env, {
      launch: () => ({ child: fixture.child, wait: processWait.promise }),
    }).start({ ...fixture.request, output: { ...fixture.request.output, write: writing } });
    fixture.child.stdout.write('last line');
    await vi.waitFor(() => expect(writing).toHaveBeenCalledOnce());
    const failure = new Error('stream disconnected');
    const stopped = expect(running.wait).rejects.toBe(failure);
    processWait.reject(failure);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fs.existsSync(fixture.markerPath)).toBe(true);
    write.resolve();
    await stopped;
    expect(fs.existsSync(fixture.markerPath)).toBe(false);
  });

  test('terminates the owned child exactly once across terminate and async disposal', async () => {
    const fixture = processFixture();
    const running = await createManagedAppLogProcesses(fixture.sessionsDir, process.env).start(
      fixture.request,
    );
    const terminating = running.terminate();
    fixture.resolveWait();
    await terminating;
    await running[Symbol.asyncDispose]();
    expect(fixture.child.kill).toHaveBeenCalledTimes(1);
    expect(fixture.child.kill).toHaveBeenCalledWith('SIGINT');
  });

  test('terminate settles when an escaped descendant keeps the output pipes open', async () => {
    const { runCmdBackground } = await vi.importActual<
      typeof import('@agent-device/host-kit/command')
    >('@agent-device/host-kit/command');
    const fixture = processFixture();
    let launched: ReturnType<typeof runCmdBackground> | undefined;
    exec.run.mockImplementation((...args: Parameters<typeof runCmdBackground>) => {
      launched = runCmdBackground(...args);
      return launched;
    });
    // SIGINT reaches only the direct child; the background loop keeps the inherited pipes open,
    // like a log process that simctl launched inside the simulator.
    let ticks = 0;
    const running = await createManagedAppLogProcesses(fixture.sessionsDir, process.env).start({
      ...fixture.request,
      output: { ...fixture.request.output, write: async () => void (ticks += 1) },
      command: {
        kind: 'host',
        request: {
          executable: 'sh',
          args: ['-c', '(while echo tick; do sleep 0.1; done) & exec sleep 30'],
          allowFailure: true,
        },
      },
    });
    await vi.waitFor(() => expect(ticks).toBeGreaterThan(0));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let terminated = false;
      void running.terminate().then(() => (terminated = true));
      await vi.waitFor(() => expect(launched?.child.signalCode).toBe('SIGINT'));

      await vi.advanceTimersByTimeAsync(4_000);

      await vi.waitFor(() => expect(terminated).toBe(true));
      await expect(running.wait).resolves.toMatchObject({ exitCode: 1 });
      expect(fs.existsSync(fixture.markerPath)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('retains a marker that is corrupted before the managed child exits', async () => {
    const fixture = processFixture();
    const running = await createManagedAppLogProcesses(fixture.sessionsDir, process.env).start(
      fixture.request,
    );
    fs.writeFileSync(fixture.markerPath, '{corrupt');
    fixture.resolveWait();
    await running.wait;
    expect(fs.readFileSync(fixture.markerPath, 'utf8')).toBe('{corrupt');
  });

  test('rejects marker paths outside the sessions root', async () => {
    const fixture = processFixture({ settled: true });
    await expect(
      createManagedAppLogProcesses(fixture.sessionsDir, process.env).start({
        ...fixture.request,
        markerPath: path.join(path.dirname(fixture.sessionsDir), 'app-log.pid'),
      }),
    ).rejects.toThrow('outside the daemon-owned sessions directory');
  });

  test('rejects a symlinked marker directory that escapes the sessions root', async () => {
    const fixture = processFixture({ settled: true });
    const outside = path.join(path.dirname(fixture.sessionsDir), 'outside');
    const linked = path.join(fixture.sessionsDir, 'linked');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, linked);
    await expect(
      createManagedAppLogProcesses(fixture.sessionsDir, process.env).start({
        ...fixture.request,
        markerPath: path.join(linked, 'app-log.pid'),
      }),
    ).rejects.toThrow('resolves outside');
    expect(exec.run).not.toHaveBeenCalled();
  });

  test('retains a final app-log.pid symlink as invalid evidence without following it', async () => {
    const fixture = processFixture({ settled: true });
    const outsidePath = path.join(path.dirname(fixture.sessionsDir), 'outside-marker.json');
    const outsideMarker = {
      pid: 99,
      startTime: processIdentity.startTime,
      command: processIdentity.command,
    };
    fs.writeFileSync(outsidePath, `${JSON.stringify(outsideMarker)}\n`);
    fs.symlinkSync(outsidePath, fixture.markerPath);
    const processes = createManagedAppLogProcesses(fixture.sessionsDir, process.env);

    await expect(processes.readMarker(fixture.markerPath)).resolves.toMatchObject({
      status: 'invalid',
    });
    const recovery = await recoverLegacyAppLogMarkersAfterDaemonLock(fixture.sessionsDir);
    expect(recovery.retained).toEqual([
      expect.objectContaining({ markerPath: fixture.markerPath, reason: 'invalid' }),
    ]);
    await expect(processes.start(fixture.request)).rejects.toThrow(
      'must be recovered before start',
    );
    expect(exec.run).not.toHaveBeenCalled();
    expect(fs.readFileSync(outsidePath, 'utf8')).toBe(`${JSON.stringify(outsideMarker)}\n`);
    expect(fs.lstatSync(fixture.markerPath).isSymbolicLink()).toBe(true);
  });

  test('skips path validation only for absent legacy markers', async () => {
    const sessionsDir = mkdtempForTestSync('agent-device-app-log-discovery-');
    roots.push(sessionsDir);
    const absent = path.join(sessionsDir, 'absent');
    fs.mkdirSync(absent);
    fs.writeFileSync(path.join(absent, 'app.log'), 'log');
    const dangling = path.join(sessionsDir, 'dangling');
    fs.mkdirSync(dangling);
    const markerPath = path.join(dangling, 'app-log.pid');
    fs.symlinkSync('missing-target', markerPath);

    const realpath = vi.spyOn(fs.realpathSync, 'native');
    try {
      const result = await recoverLegacyAppLogMarkersAfterDaemonLock(sessionsDir);
      expect(realpath).not.toHaveBeenCalledWith(absent);
      expect(realpath).toHaveBeenCalledWith(dangling);
      expect(result.retained).toEqual([expect.objectContaining({ markerPath, reason: 'invalid' })]);
    } finally {
      realpath.mockRestore();
    }
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'retains a legacy marker when discovery cannot inspect its directory',
    async () => {
      const sessionsDir = mkdtempForTestSync('agent-device-app-log-denied-');
      roots.push(sessionsDir);
      const markerPath = legacyMarker(sessionsDir, 'denied', 99);
      const directory = path.dirname(markerPath);
      fs.chmodSync(directory, 0o000);
      try {
        const result = await recoverLegacyAppLogMarkersAfterDaemonLock(sessionsDir);
        expect(result.retained).toEqual([
          expect.objectContaining({ markerPath, reason: 'invalid' }),
        ]);
      } finally {
        fs.chmodSync(directory, 0o700);
      }
    },
  );

  test('recovers only complete owned legacy markers and retains untrusted evidence', async () => {
    const root = mkdtempForTestSync('agent-device-app-log-legacy-');
    roots.push(root);
    const sessionsDir = path.join(root, 'sessions');
    const recoveredPath = legacyMarker(sessionsDir, 'recovered', {
      pid: 99,
      startTime: processIdentity.startTime,
      command: processIdentity.command,
    });
    const invalidPath = legacyMarker(sessionsDir, 'invalid', 99);
    const corruptPath = legacyMarker(sessionsDir, 'corrupt', { pid: 99 });
    const skippedPath = legacyMarker(sessionsDir, 'manifest', {
      pid: 99,
      startTime: processIdentity.startTime,
      command: processIdentity.command,
    });
    fs.writeFileSync(path.join(path.dirname(skippedPath), 'app-log.resource.json'), '{}');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      processIdentity.alive = false;
      return true;
    });
    const result = await recoverLegacyAppLogMarkersAfterDaemonLock(sessionsDir);
    kill.mockRestore();

    expect(result.recovered).toEqual([recoveredPath]);
    expect(result.retained).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ markerPath: invalidPath, reason: 'invalid' }),
        expect.objectContaining({ markerPath: corruptPath, reason: 'invalid' }),
      ]),
    );
    expect(fs.existsSync(recoveredPath)).toBe(false);
    expect(fs.existsSync(invalidPath)).toBe(true);
    expect(fs.existsSync(corruptPath)).toBe(true);
    expect(fs.existsSync(skippedPath)).toBe(true);
  });

  // A crash after the stream publishes its marker but before the session adopts it leaves the
  // lifetime-scoped marker as the only cleanup evidence.
  test('recovers lifetime-scoped markers that no durable record owns', async () => {
    const root = mkdtempForTestSync('agent-device-app-log-lifetime-marker-');
    roots.push(root);
    const sessionsDir = path.join(root, 'sessions');
    const identity = {
      pid: 99,
      startTime: processIdentity.startTime,
      command: processIdentity.command,
    };
    const unadoptedPath = legacyMarker(sessionsDir, 'lifetimes/lifetime-unadopted', identity);
    const ownedPath = legacyMarker(sessionsDir, 'lifetimes/lifetime-owned', identity);
    appLogResourceStore.write(
      appLogResourceStore.resolvePath(path.join(sessionsDir, 'default')),
      createDurableResourceEnvelope({
        resourceKind: 'app-log',
        sessionId: 'default',
        device: { id: 'emulator-5554', family: 'android', kind: 'emulator' },
        owner: localRuntimeOwner('android'),
        fence: { token: 'fence', generation: 1 },
        lifecycle: 'open',
        descriptor: {
          version: 1,
          body: {
            transport: 'android-logcat-local',
            outputPath: path.join(sessionsDir, 'lifetimes', 'lifetime-owned', 'app.log'),
            pidPath: ownedPath,
            lifetimeId: 'lifetime-owned',
          },
        },
      }),
    );
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      processIdentity.alive = false;
      return true;
    });
    const result = await recoverLegacyAppLogMarkersAfterDaemonLock(sessionsDir);
    kill.mockRestore();

    expect(result).toEqual({ recovered: [unadoptedPath], retained: [] });
    expect(fs.existsSync(unadoptedPath)).toBe(false);
    expect(fs.existsSync(ownedPath)).toBe(true);
  });

  test('leaves lifetime-scoped markers alone while an app-log record cannot be decoded', async () => {
    const root = mkdtempForTestSync('agent-device-app-log-lifetime-undecodable-');
    roots.push(root);
    const sessionsDir = path.join(root, 'sessions');
    const markerPath = legacyMarker(sessionsDir, 'lifetimes/lifetime-unknown', {
      pid: 99,
      startTime: processIdentity.startTime,
      command: processIdentity.command,
    });
    const resourcePath = appLogResourceStore.resolvePath(path.join(sessionsDir, 'default'));
    fs.mkdirSync(path.dirname(resourcePath), { recursive: true });
    fs.writeFileSync(resourcePath, '{');

    const result = await recoverLegacyAppLogMarkersAfterDaemonLock(sessionsDir);

    expect(result).toEqual({ recovered: [], retained: [] });
    expect(fs.existsSync(markerPath)).toBe(true);
  });

  test('scopes ownership-lost legacy markers to the device encoded by their command', async () => {
    const root = mkdtempForTestSync('agent-device-app-log-legacy-identity-');
    roots.push(root);
    const sessionsDir = path.join(root, 'sessions');
    const markerPath = legacyMarker(sessionsDir, 'android', {
      pid: 99,
      startTime: processIdentity.startTime,
      command: 'adb -s emulator-5554 logcat -v time',
    });
    processIdentity.command = 'unrelated process';

    const result = await recoverLegacyAppLogMarkersAfterDaemonLock(sessionsDir);

    expect(result.retained).toEqual([
      {
        markerPath,
        reason: 'ownership-lost',
        device: {
          id: 'emulator-5554',
          family: 'android',
          kind: 'emulator',
          target: 'mobile',
        },
      },
    ]);
    expect(fs.existsSync(markerPath)).toBe(true);
  });
});

function legacyMarker(sessionsDir: string, sessionId: string, marker: unknown): string {
  const sessionDir = path.join(sessionsDir, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const markerPath = path.join(sessionDir, 'app-log.pid');
  fs.writeFileSync(markerPath, `${JSON.stringify(marker)}\n`);
  return markerPath;
}

function processFixture(options: { settled?: boolean; rejectOutput?: boolean } = {}) {
  const root = mkdtempForTestSync('agent-device-app-log-process-');
  roots.push(root);
  const sessionsDir = path.join(root, 'sessions');
  const sessionDir = path.join(sessionsDir, 'one');
  fs.mkdirSync(sessionDir, { recursive: true });
  const markerPath = path.join(sessionDir, 'app-log.pid');
  const child = Object.assign(new EventEmitter(), {
    pid: 99,
    exitCode: null as number | null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
  let resolveWait = () => {};
  const wait = options.settled
    ? Promise.resolve({ stdout: '', stderr: '', exitCode: 0 })
    : new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => {
        resolveWait = () => resolve({ stdout: '', stderr: '', exitCode: 0 });
      });
  exec.run.mockReturnValue({ child, wait });
  return {
    sessionsDir,
    markerPath,
    child,
    resolveWait,
    request: {
      command: {
        kind: 'host',
        request: { executable: 'adb', args: ['logcat', '--pid', '123'], allowFailure: true },
      },
      output: {
        write: async () => {
          if (options.rejectOutput) throw new Error('sink failed');
        },
        [Symbol.asyncDispose]: async () => {},
      },
      markerPath,
    } as const,
  };
}
