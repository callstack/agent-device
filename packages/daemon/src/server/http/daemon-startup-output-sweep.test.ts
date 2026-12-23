import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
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
import { sweepDaemonOutputs } from './daemon-startup-output-sweep.ts';

const listening = vi.hoisted(() => ({ observe: () => {} }));
vi.mock('./server-startup.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./server-startup.ts')>();
  return {
    ...actual,
    openDaemonServers: async (...args: Parameters<typeof actual.openDaemonServers>) => {
      listening.observe();
      return await actual.openDaemonServers(...args);
    },
  };
});

const device = { platform: 'android', id: 'device-1', name: 'Pixel', kind: 'emulator' } as const;
const producer = { lifetimeId: 'lifetime', tenantId: undefined, leaseVerifier: null };

/** One daemon's state directory. A second `start` is the next daemon after a kill: no cleanup ran. */
function daemonState() {
  const stateDir = mkdtempForTestSync('daemon-output-sweep-');
  const sessionsDir = path.join(stateDir, 'sessions');
  const write = (session: string, name: string, contents = 'content') => {
    const file = path.join(sessionsDir, session, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return file;
  };
  return {
    stateDir,
    sessionsDir,
    write,
    start: () => {
      const runtime = createRuntimeStateHandle();
      onTestFinished(() => runtime.dispose());
      const diagnostics: ResourceDiagnostic[] = [];
      runtime.run(() => sweepDaemonOutputs(stateDir, sessionsDir, (it) => diagnostics.push(it)));
      const reserve = () => {
        const { path: file } = runtime.run(() =>
          reserveFileOutput('screenshot', 'a.png', producer),
        );
        fs.writeFileSync(file, 'image');
        return file;
      };
      return { diagnostics, reserve };
    },
    record: (
      store: typeof screenRecordingResourceStore | typeof perfCaptureResourceStore,
      session: string,
      lifecycle: 'open' | 'completed',
      paths: Record<string, string>,
    ) => {
      const { envelope } = makeTestScreenRecordingResource({ name: session, device });
      const metadata = { ...envelope.metadata, ...paths };
      const { resourceKind } = store;
      const contents = JSON.stringify({ ...envelope, resourceKind, lifecycle, metadata });
      write(session, path.basename(store.resolvePath('.')), contents);
    },
  };
}

const present = (files: string[]) => files.filter((file) => fs.existsSync(file));

test('a start removes each output kind that a killed daemon of the same state directory left', () => {
  const state = daemonState();
  const other = daemonState();
  const id = randomUUID;
  const left = [
    state.start().reserve(),
    ...[
      `recording-${id()}.mp4`,
      `recording-${id()}.part-002.webm`,
      `recording-${id()}.gesture-telemetry.json`,
      `trace-${id()}.log`,
      `${id()}-perf-cpu-profile.trace/bundle`,
      `${id()}-perf-trace.trace/bundle`,
      `${id()}-app.perfetto-trace`,
      `${id()}-cpu.perf.data`,
      `${id()}.trace/bundle`,
    ].map((name) => state.write('done', name)),
  ];
  state.record(screenRecordingResourceStore, 'done', 'completed', { remoteCapturePath: left[1]! });
  const kept = [
    other.start().reserve(),
    other.write('done', `recording-${id()}.mp4`),
    ...[
      'recording-1.mp4',
      'trace.log',
      'flow.ad',
      `my-recording-${id()}.mp4`,
      `recording-${id()}.mp4.bak`,
      `${id()}.har`,
      `artifacts/recording-${id()}.mp4`,
    ].map((name) => state.write('done', name)),
  ];

  expect(state.start().diagnostics).toEqual([]);
  expect(present(left)).toEqual([]);
  expect(present(kept)).toEqual(kept);
});

test('an unfinished capture keeps its files until it completes', () => {
  const state = daemonState();
  const id = randomUUID();
  const recording = ['.mp4', '.part-002.mp4', '.gesture-telemetry.json'].map((suffix) =>
    state.write('one', `recording-${id}${suffix}`),
  );
  const earlier = state.write('one', `recording-${randomUUID()}.mp4`);
  const profile = state.write('two', `${randomUUID()}-cpu.perf.data`);
  const unnamed = state.write('three', `${randomUUID()}-cpu.perf.data`);
  const settle = (lifecycle: 'open' | 'completed') => {
    state.record(screenRecordingResourceStore, 'one', lifecycle, {
      remoteCapturePath: recording[0]!,
    });
    state.record(perfCaptureResourceStore, 'two', lifecycle, { remoteCaptureOutputPath: profile });
    state.record(perfCaptureResourceStore, 'three', lifecycle, {});
  };
  settle('open');
  expect(state.start().diagnostics).toEqual([]);
  expect(present([...recording, earlier, profile, unnamed])).toEqual([
    ...recording,
    profile,
    unnamed,
  ]);

  settle('completed');
  state.start();
  expect(present([...recording, profile, unnamed])).toEqual([]);
});

test.skipIf(process.platform === 'win32').each([
  [
    'links elsewhere',
    (state: ReturnType<typeof daemonState>) =>
      fs.symlinkSync(state.stateDir, path.join(state.sessionsDir, 'linked')),
  ],
  [
    'has an unreadable record',
    (state: ReturnType<typeof daemonState>) =>
      state.write('broken', 'screen-recording.resource.json', '{'),
  ],
  [
    'cannot be listed',
    (state: ReturnType<typeof daemonState>) => {
      state.write('closed', 'file');
      fs.chmodSync(path.join(state.sessionsDir, 'closed'), 0o000);
      onTestFinished(() => fs.chmodSync(path.join(state.sessionsDir, 'closed'), 0o700));
    },
  ],
])('a session entry that %s keeps every capture file and is reported', (_name, damage) => {
  const state = daemonState();
  const reserved = state.start().reserve();
  const recording = state.write('done', `recording-${randomUUID()}.mp4`);
  damage(state);

  expect(state.start().diagnostics).toMatchObject([
    { phase: 'daemon_output_sweep_failed', resourcePath: state.sessionsDir },
  ]);
  expect(present([recording, reserved])).toEqual([recording]);
});

test.skipIf(process.platform === 'win32')(
  'a linked sessions root is swept without following links',
  () => {
    const state = daemonState();
    const volume = mkdtempForTestSync('daemon-output-volume-');
    fs.symlinkSync(volume, state.sessionsDir);
    const recording = state.write('done', `recording-${randomUUID()}.mp4`);
    const user = path.join(state.stateDir, 'user.mp4');
    fs.writeFileSync(user, 'user');
    const link = path.join(state.sessionsDir, 'done', `${randomUUID()}.trace`);
    fs.symlinkSync(user, link);
    const reserved = path.dirname(state.start().reserve());
    fs.symlinkSync(state.stateDir, `${reserved}-link`);
    onTestFinished(() => fs.unlinkSync(`${reserved}-link`));

    expect(state.start().diagnostics).toEqual([]);
    expect(present([recording, link, reserved])).toEqual([]);
    expect(present([user, `${reserved}-link`])).toHaveLength(2);
  },
);

test('a daemon sweeps before it listens, and starts when the sweep fails', async () => {
  const state = daemonState();
  const recording = state.write('done', `recording-${randomUUID()}.mp4`);
  const start = async () => {
    let atListening: string[] | undefined;
    listening.observe = () => {
      atListening = present([recording]);
    };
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
    return atListening;
  };
  expect(await start()).toEqual([]);

  fs.writeFileSync(recording, 'content');
  state.write('broken', 'screen-recording.resource.json', '{');
  expect(await start()).toEqual([recording]);
  expect(fs.readFileSync(resolveDaemonPaths(state.stateDir).logPath, 'utf8')).toContain(
    'daemon_output_sweep_failed',
  );
});
