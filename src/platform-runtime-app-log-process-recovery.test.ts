import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { AppLogProcessMarker } from '@agent-device/contracts/app-log-runtime';
import { isProcessAlive, readProcessIdentityFacts } from '@agent-device/host-kit/process';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import {
  createManagedAppLogProcesses,
  recoverLegacyAppLogMarkersAfterDaemonLock,
} from './platform-runtime-app-log-process.ts';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test('recovery stops an orphaned stream that replaced itself through exec', async () => {
  const { sessionsDir, markerPath, running } = await startExecedStream();
  const recorded = readMarkerFile(markerPath);
  const live = await readProcessIdentityFacts(recorded.pid);
  expect(recorded.command).toMatch(/\/xcrun simctl spawn sim-1 log stream$/);
  expect(live.command).toMatch(/\/bin\/simctl spawn sim-1 log stream$/);
  expect(live.command).not.toContain('xcrun');

  const result = await recoverLegacyAppLogMarkersAfterDaemonLock(sessionsDir);

  expect(result).toEqual({ recovered: [markerPath], retained: [] });
  await running.wait;
  expect(isProcessAlive(recorded.pid)).toBe(false);
});

test.each<[string, (actual: AppLogProcessMarker) => AppLogProcessMarker]>([
  ['a reused pid', (actual) => ({ ...actual, startTime: 'posix:1000' })],
  ['another command', (actual) => ({ ...actual, command: 'xcrun simctl spawn sim-1 log stream' })],
])('recovery leaves the live process of %s alone', async (_name, recorded) => {
  const { child, marker } = await startBystander();
  const { sessionsDir, markerPath } = sessionFixture();
  fs.writeFileSync(markerPath, `${JSON.stringify(recorded(marker))}\n`);

  const result = await recoverLegacyAppLogMarkersAfterDaemonLock(sessionsDir);

  expect(result.recovered).toEqual([]);
  expect(result.retained).toMatchObject([{ markerPath, reason: 'ownership-lost' }]);
  expect(child.exitCode ?? child.signalCode).toBeNull();
  expect(isProcessAlive(marker.pid)).toBe(true);
});

test.each([
  ['simulator', 'simctl spawn sim-2 log stream'],
  ['tool', 'devicectl spawn sim-1 log stream'],
])('recovery leaves a stream of another %s alone', async (_name, command) => {
  const { sessionsDir, markerPath, running } = await startExecedStream();
  const recorded = readMarkerFile(markerPath);
  fs.writeFileSync(markerPath, `${JSON.stringify({ ...recorded, command: `xcrun ${command}` })}\n`);

  const result = await recoverLegacyAppLogMarkersAfterDaemonLock(sessionsDir);

  expect(result.retained).toMatchObject([{ markerPath, reason: 'ownership-lost' }]);
  expect(isProcessAlive(recorded.pid)).toBe(true);
  await running.terminate();
});

test('recovery stops the process that an old marker names exactly', async () => {
  const { child, marker } = await startBystander();
  const { sessionsDir, markerPath } = sessionFixture();
  const exited = once(child, 'exit');
  fs.writeFileSync(markerPath, `${JSON.stringify(marker)}\n`);

  const result = await recoverLegacyAppLogMarkersAfterDaemonLock(sessionsDir);

  expect(result).toEqual({ recovered: [markerPath], retained: [] });
  await exited;
  expect(child.signalCode).toBe('SIGTERM');
});

function sessionFixture() {
  const root = mkdtempForTestSync('agent-device-app-log-recovery-');
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionsDir = path.join(root, 'sessions');
  const markerPath = path.join(sessionsDir, 'one', 'app-log.pid');
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  return { root, sessionsDir, markerPath };
}

/** An `xcrun` stand-in whose marker is published before it execs the `simctl` stand-in. */
async function startExecedStream() {
  const { root, sessionsDir, markerPath } = sessionFixture();
  const gate = path.join(root, 'gate');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const script = (name: string, body: string) => {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path.join(bin, name);
  };
  const simctl = script('simctl', 'echo streaming\nwhile :; do sleep 0.05; done');
  const xcrun = script(
    'xcrun',
    `while [ ! -e '${gate}' ]; do sleep 0.02; done\nshift\nexec '${simctl}' "$@"`,
  );
  const output = vi.fn(async () => {});
  const running = await createManagedAppLogProcesses(sessionsDir, process.env).start({
    command: {
      kind: 'host',
      request: {
        executable: xcrun,
        args: ['simctl', 'spawn', 'sim-1', 'log', 'stream'],
        allowFailure: true,
      },
    },
    output: { write: output, [Symbol.asyncDispose]: async () => {} },
    markerPath,
  });
  cleanups.push(async () => await running.terminate());
  fs.writeFileSync(gate, '');
  await vi.waitFor(() => expect(output).toHaveBeenCalled());
  return { sessionsDir, markerPath, running };
}

async function startBystander(): Promise<{ child: ChildProcess; marker: AppLogProcessMarker }> {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  cleanups.push(() => void child.kill('SIGKILL'));
  await once(child, 'spawn');
  const pid = child.pid!;
  const { startTime, command } = await readProcessIdentityFacts(pid);
  return { child, marker: { pid, startTime: startTime!, command: command! } };
}

function readMarkerFile(markerPath: string): AppLogProcessMarker {
  return JSON.parse(fs.readFileSync(markerPath, 'utf8')) as AppLogProcessMarker;
}
