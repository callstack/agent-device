import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { perfCaptureResourceStore } from '@agent-device/capture-kit/perf-capture-resource-store';
import { screenRecordingResourceStore } from '@agent-device/capture-kit/screen-recording-resource-store';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import type { ResourceDiagnostic } from '@agent-device/host-kit/diagnostics';
import { createRuntimeStateHandle } from '@agent-device/host-kit/runtime-slots';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { daemonRuntimeDepsFixture } from '../../__tests__/support/daemon-runtime-deps-fixture.ts';
import { makeTestScreenRecordingResource } from '../../__tests__/support/screen-recording-live-handle.ts';
import { reserveFileOutput } from '../../resources/artifact-tracking.ts';
import { startDaemonRuntime } from './daemon-runtime.ts';
import { sweepDaemonOutputsAtStartup } from './daemon-startup-output-sweep.ts';

const device = { platform: 'android', id: 'device-1', name: 'Pixel', kind: 'emulator' } as const;
const producer = { lifetimeId: 'lifetime', tenantId: undefined, leaseVerifier: null };

/** One daemon's state directory. A second `start` is the next daemon after a kill: no cleanup ran. */
function daemonState() {
  const stateDir = mkdtempForTestSync('daemon-output-sweep-');
  const outputs = path.join(stateDir, 'outputs');
  const sessionsDir = path.join(stateDir, 'sessions');
  const write = (file: string, contents = 'content') => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return file;
  };
  return {
    outputs,
    record: path.join(stateDir, 'reserved-output-root'),
    stateDir,
    write,
    capture: (name: string) => write(path.join(outputs, name)),
    start: () => {
      const runtime = createRuntimeStateHandle();
      onTestFinished(() => runtime.dispose());
      const diagnostics: ResourceDiagnostic[] = [];
      runtime.run(() =>
        sweepDaemonOutputsAtStartup(stateDir, sessionsDir, (entry) => diagnostics.push(entry)),
      );
      return {
        diagnostics,
        reserve: () =>
          write(runtime.run(() => reserveFileOutput('screenshot', 'a.png', producer)).path),
      };
    },
    manifest: (
      store: typeof screenRecordingResourceStore | typeof perfCaptureResourceStore,
      session: string,
      file: string,
      lifecycle: 'open' | 'completed',
    ) => {
      const { envelope } = makeTestScreenRecordingResource({ name: session, device });
      const metadata = { ...envelope.metadata, remoteCapturePath: file };
      const { resourceKind } = store;
      write(
        store.resolvePath(path.join(sessionsDir, session)),
        JSON.stringify({ ...envelope, resourceKind, lifecycle, metadata }),
      );
    },
  };
}

test('a start removes every private output that a killed daemon of the same state directory left', () => {
  const state = daemonState();
  const other = daemonState();
  const left = [
    state.start().reserve(),
    state.capture(`recording-${randomUUID()}.mp4`),
    state.capture(`${randomUUID()}-cpu.perf.data`),
    state.capture(`trace-${randomUUID()}.log`),
    state.write(path.join(state.outputs, `${randomUUID()}.trace`, 'bundle', 'data')),
  ];
  state.manifest(screenRecordingResourceStore, 'done', left[1]!, 'completed');
  const session = path.join(state.stateDir, 'sessions', 'done');
  const kept = [
    other.start().reserve(),
    other.capture(`recording-${randomUUID()}.mp4`),
    state.capture('placed-by-hand.mp4'),
    state.write(path.join(session, 'recording-1.mp4')),
    state.write(path.join(session, `recording-${randomUUID()}.mp4`)),
    state.write(path.join(session, 'trace.log')),
    state.write(path.join(session, 'flow.ad')),
    state.write(path.join(state.stateDir, 'network-har', 'lease.har')),
  ];

  expect(state.start().diagnostics).toEqual([]);

  expect(left.filter((file) => fs.existsSync(file))).toEqual([]);
  expect(kept.filter((file) => !fs.existsSync(file))).toEqual([]);
  expect(fs.existsSync(state.record)).toBe(false);
});

test('an unfinished capture keeps its files until it completes', () => {
  const state = daemonState();
  const id = randomUUID();
  const recording = [
    state.capture(`recording-${id}.mp4`),
    state.capture(`recording-${id}.part-002.mp4`),
    state.capture(`recording-${id}.gesture-telemetry.json`),
  ];
  const profile = state.capture(`${randomUUID()}-cpu.perf.data`);
  const earlier = state.capture(`recording-${randomUUID()}.mp4`);
  state.manifest(screenRecordingResourceStore, 'one', recording[0]!, 'open');
  state.manifest(perfCaptureResourceStore, 'two', profile, 'open');

  expect(state.start().diagnostics).toEqual([]);
  expect([...recording, profile].every((file) => fs.existsSync(file))).toBe(true);
  expect(fs.existsSync(earlier)).toBe(false);

  state.manifest(screenRecordingResourceStore, 'one', recording[0]!, 'completed');
  state.manifest(perfCaptureResourceStore, 'two', profile, 'completed');
  state.start();
  expect(fs.readdirSync(state.outputs)).toEqual([]);
});

test('an unreadable capture record keeps every capture file and says so', () => {
  const state = daemonState();
  const recording = state.capture(`recording-${randomUUID()}.mp4`);
  const record = screenRecordingResourceStore.resolvePath(path.join(state.stateDir, 'sessions/x'));
  state.write(record, '{');

  expect(state.start().diagnostics).toMatchObject([
    { phase: 'daemon_output_sweep_failed', resourcePath: state.outputs },
  ]);
  expect(fs.existsSync(recording)).toBe(true);
});

test.skipIf(process.platform === 'win32')(
  'a tampered or foreign recorded path deletes nothing and is cleared',
  () => {
    const state = daemonState();
    const user = path.dirname(state.write(path.join(state.stateDir, 'user', 'keep')));
    const unprefixed = mkdtempForTestSync('someone-else-');
    const temporary = path.dirname(unprefixed);
    const link = path.join(temporary, `agent-device-outputs-${randomUUID()}`);
    fs.symlinkSync(user, link);
    onTestFinished(() => fs.unlinkSync(link));

    for (const recorded of [user, link, unprefixed, temporary]) {
      fs.writeFileSync(state.record, recorded);
      expect(state.start().diagnostics, recorded).toMatchObject([
        { phase: 'daemon_output_sweep_failed', resourcePath: state.record },
      ]);
      expect(fs.existsSync(recorded)).toBe(true);
      expect(fs.existsSync(path.join(user, 'keep'))).toBe(true);
      expect(fs.existsSync(state.record)).toBe(false);
    }
  },
);

test.skipIf(process.platform === 'win32')('the sweep never follows a link', () => {
  const state = daemonState();
  const target = state.write(path.join(state.stateDir, 'user', `recording-${randomUUID()}.mp4`));
  fs.symlinkSync(path.dirname(target), state.outputs);
  expect(state.start().diagnostics).toHaveLength(1);
  expect(fs.existsSync(target)).toBe(true);

  fs.unlinkSync(state.outputs);
  fs.mkdirSync(state.outputs);
  fs.symlinkSync(path.dirname(target), path.join(state.outputs, `${randomUUID()}.trace`));
  expect(state.start().diagnostics).toEqual([]);
  expect(fs.readdirSync(state.outputs)).toEqual([]);
  expect(fs.existsSync(target)).toBe(true);
});

test('a daemon sweeps before it listens, and starts when the sweep fails', async () => {
  const state = daemonState();
  const recording = state.capture(`recording-${randomUUID()}.mp4`);
  const start = async () => {
    const runtime = await startDaemonRuntime({
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: state.stateDir,
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: () => {} },
      composeDeps: daemonRuntimeDepsFixture(),
    });
    expect(runtime.httpPort).toBeTypeOf('number');
    await runtime.close();
  };
  await start();
  expect(fs.existsSync(recording)).toBe(false);

  fs.rmdirSync(state.outputs);
  fs.writeFileSync(state.outputs, 'not a directory');
  await start();
  expect(fs.readFileSync(resolveDaemonPaths(state.stateDir).logPath, 'utf8')).toContain(
    'daemon_output_sweep_failed',
  );
});
