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
  const stream = await startExecedStream();
  expect(stream.initialMarker.command).toContain('while');
  expect((await readProcessIdentityFacts(stream.initialMarker.pid)).command).toMatch(/^tail /);

  // Recovery sees only the disk, as the next daemon does.
  await vi.waitFor(async () => {
    const result = await recoverLegacyAppLogMarkersAfterDaemonLock(stream.sessionsDir);
    expect(result).toEqual({ recovered: [stream.markerPath], retained: [] });
  });

  await stream.running.wait;
  expect(isProcessAlive(stream.initialMarker.pid)).toBe(false);
});

test('a normal stop clears the marker that the exec refreshed', async () => {
  const stream = await startExecedStream();
  await vi.waitFor(() => expect(readMarkerFile(stream.markerPath).command).toMatch(/^tail /));
  expect(fs.readdirSync(path.dirname(stream.markerPath))).toEqual(['app-log.pid']);

  await stream.running.terminate();

  expect(fs.existsSync(stream.markerPath)).toBe(false);
});

test.each<[string, (actual: AppLogProcessMarker) => AppLogProcessMarker]>([
  ['a reused pid', (actual) => ({ ...actual, startTime: 'Sun Aug 9 22:00:00 2026' })],
  [
    'an old marker with the command from before exec',
    (actual) => ({ ...actual, command: 'xcrun simctl spawn sim-1 log stream' }),
  ],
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

/** A shell that publishes its marker, then execs `tail`, whose first output follows the exec. */
async function startExecedStream() {
  const { root, sessionsDir, markerPath } = sessionFixture();
  const gate = path.join(root, 'gate');
  const source = path.join(root, 'source.log');
  fs.writeFileSync(source, 'streaming\n');
  const output = vi.fn(async () => {});
  const running = await createManagedAppLogProcesses(sessionsDir, process.env).start({
    command: {
      kind: 'host',
      request: {
        executable: 'sh',
        args: [
          '-c',
          'while [ ! -e "$1" ]; do sleep 0.02; done; exec tail -f "$2"',
          'sh',
          gate,
          source,
        ],
        allowFailure: true,
      },
    },
    output: { write: output, [Symbol.asyncDispose]: async () => {} },
    markerPath,
  });
  cleanups.push(async () => await running.terminate());
  const initialMarker = readMarkerFile(markerPath);
  fs.writeFileSync(gate, '');
  await vi.waitFor(() => expect(output).toHaveBeenCalled());
  return { sessionsDir, markerPath, running, initialMarker };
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
