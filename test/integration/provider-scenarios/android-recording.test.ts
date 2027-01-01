import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { collectedRecordingPath } from '@agent-device/capture-kit/recording-stop-sequence';
import { assertRecordingStopped, assertRpcError, assertRpcOk } from './assertions.ts';
import { likelyPlayableMp4Container } from './harness.ts';
import { PROVIDER_SCENARIO_ANDROID } from './fixtures.ts';
import {
  createAndroidRecordingScenarioHarness,
  seedAndroidRecordingResource,
  stopAndroidRecording,
  withAndroidRecordingScenario,
} from './android-recording-fixtures.ts';
import { buildAndroidRecordingManifest } from './android-recording-manifest-fixtures.ts';
import {
  createAndroidRecordingProvider,
  type PullCall,
} from './android-recording-provider-fixtures.ts';
import type { AndroidAdbProvider } from '@agent-device/platform-android/mechanics';

test.each(['running', 'zombie'] as const)(
  'Provider-backed integration Android record start and stop with a %s recorder',
  async (state) => {
    await withAndroidRecordingScenario(
      'agent-device-provider-scenario-android-record-',
      async (tmpDir) => {
        const calls: string[][] = [];
        const pulls: PullCall[] = [];
        const outputPath = path.join(tmpDir, 'sessionless.mp4');
        const provider = createAndroidRecordingProvider({ calls, pulls });
        let exited = false;
        const daemon = await createAndroidRecordingScenarioHarness(
          {
            androidAdbProvider: () => ({
              exec: async (args, options) => {
                const command = args.join(' ');
                if (
                  exited &&
                  (command === 'shell cat /proc/4321/stat' ||
                    command === 'shell cat /proc/4321/cmdline')
                ) {
                  calls.push([...args]);
                  return {
                    stdout: command.endsWith('/stat')
                      ? '4321 (screenrecord) Z 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 101'
                      : '',
                    stderr: '',
                    exitCode: 0,
                  };
                }
                return await provider.exec(args, options);
              },
            }),
            deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
          },
          tmpDir,
        );
        try {
          const started = await daemon.callCommand('record', ['start', outputPath], {
            platform: 'android',
            serial: PROVIDER_SCENARIO_ANDROID.id,
            recordingScope: 'device',
            quality: 'high',
          });
          assert.equal(assertRpcOk<{ recording?: unknown }>(started).recording, 'started');
          exited = state === 'zombie';
          const stopped = await stopAndroidRecording(daemon, outputPath);
          assert.equal(
            assertRpcOk<{ recording?: unknown; outPath?: unknown }>(stopped).recording,
            'stopped',
          );
          assert.equal(assertRpcOk<{ outPath?: unknown }>(stopped).outPath, outputPath);
          assert.ok(calls.some((args) => args[1]?.startsWith('screenrecord --bit-rate 20000000 ')));
          assert.equal(
            calls.some((args) => args.join(' ') === 'shell kill -2 4321'),
            state === 'running',
          );
          assert.equal(pulls.length, 1);
          // The recorder's chunks land on a collected sibling and the caller's path is written from a
          // copy of them, which is what lets a failed stop leave the export absent (ADR 0024 2.3).
          assert.equal(pulls[0]?.localPath, collectedRecordingPath(outputPath));
          assert.equal(fs.existsSync(outputPath), true);
          assert.equal(fs.existsSync(collectedRecordingPath(outputPath)), false);
        } finally {
          await daemon.close();
        }
      },
    );
  },
);

test('Provider-backed integration Android record stop reattaches a matching durable descriptor', async () => {
  await withAndroidRecordingScenario(
    'agent-device-provider-scenario-android-recovery-',
    async (tmpDir) => {
      const calls: string[][] = [];
      const pulls: PullCall[] = [];
      const outputPath = path.join(tmpDir, 'recovered.mp4');
      const remotePath = '/sdcard/agent-device-recording-123456789.mp4';
      const manifest = buildAndroidRecordingManifest({
        outPath: outputPath,
        remotePath,
        sessionName: 'default',
      });
      const daemon = await createAndroidRecordingScenarioHarness(
        {
          androidAdbProvider: () =>
            createAndroidRecordingProvider({ calls, pulls, manifests: [manifest] }),
          deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
        },
        tmpDir,
      );
      seedAndroidRecordingResource(daemon, manifest);
      try {
        const stopped = await stopAndroidRecording(daemon, outputPath);
        const data = assertRpcOk<{ recording?: unknown; outPath?: unknown }>(stopped);
        assert.equal(data.recording, 'stopped');
        assert.equal(data.outPath, outputPath);
        assert.ok(
          calls.some((args) => args[1]?.includes('/sdcard/agent-device-recording-active.json')),
        );
        assert.ok(calls.some((args) => args.join(' ') === 'shell kill -2 4321'));
        assert.deepEqual(pulls, [{ remotePath, localPath: collectedRecordingPath(outputPath) }]);
        assert.equal(fs.existsSync(outputPath), true);
      } finally {
        await daemon.close();
      }
    },
  );
});

test('Provider-backed integration Android record stop returns fenced completed native evidence', async () => {
  await withAndroidRecordingScenario(
    'agent-device-provider-scenario-android-completed-',
    async (tmpDir) => {
      const calls: string[][] = [];
      const outputPath = path.join(tmpDir, 'completed.mp4');
      const manifest = buildAndroidRecordingManifest({
        outPath: outputPath,
        remotePath: '/sdcard/agent-device-recording-223456789.mp4',
        sessionName: 'default',
        completion: {
          backend: 'adb screenrecord',
          outPath: outputPath,
          startedAt: 123456789,
          completedAt: 123456999,
          scope: 'device',
          showTouches: true,
          recordOnlySession: false,
        },
      });
      const daemon = await createAndroidRecordingScenarioHarness(
        {
          androidAdbProvider: () =>
            createAndroidRecordingProvider({ calls, manifests: [manifest], deadPids: ['4321'] }),
          deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
        },
        tmpDir,
      );
      seedAndroidRecordingResource(daemon, manifest);
      try {
        const stopped = await stopAndroidRecording(daemon, outputPath);
        assert.equal(
          assertRpcOk<{ recording?: unknown; outPath?: unknown }>(stopped).recording,
          'stopped',
        );
        assert.equal(assertRpcOk<{ outPath?: unknown }>(stopped).outPath, outputPath);
        assert.equal(
          calls.some((args) => args[0] === 'pull' || args[1]?.startsWith('kill ')),
          false,
        );
      } finally {
        await daemon.close();
      }
    },
  );
});

const ANDROID_MARKER_REMOVAL = 'shell rm -f /sdcard/agent-device-recording-active.json';

test('Provider-backed integration Android record start retires completed evidence after the emulator reassigns its recorder pid', async () => {
  await withAndroidRecordingScenario(
    'agent-device-provider-scenario-android-pid-reuse-',
    async (tmpDir) => {
      const calls: string[][] = [];
      const previousPath = path.join(tmpDir, 'previous.mp4');
      const outputPath = path.join(tmpDir, 'reused.mp4');
      const remotePath = '/sdcard/agent-device-recording-523456789.mp4';
      const manifest = buildAndroidRecordingManifest({
        outPath: previousPath,
        remotePath,
        sessionName: 'default',
        chunks: [{ index: 1, remotePath, remotePid: '4004', remoteStartTime: '3766' }],
        completion: {
          backend: 'adb screenrecord',
          outPath: previousPath,
          startedAt: 123456789,
          completedAt: 123456999,
          scope: 'device',
          showTouches: true,
          recordOnlySession: false,
        },
      });
      fs.writeFileSync(previousPath, 'saved recording');
      const daemon = await createAndroidRecordingScenarioHarness(
        {
          androidAdbProvider: () =>
            createAndroidRecordingProvider({
              calls,
              manifests: [manifest],
              reusedPids: [{ pid: '4004', startTime: '5432' }],
            }),
          deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
        },
        tmpDir,
      );
      try {
        const started = await daemon.callCommand('record', ['start', outputPath], {
          platform: 'android',
          serial: PROVIDER_SCENARIO_ANDROID.id,
          recordingScope: 'device',
        });
        assert.equal(assertRpcOk<{ recording?: unknown }>(started).recording, 'started');
        assert.ok(
          calls.some((args) => args.join(' ') === `shell rm -f ${remotePath}`),
          'retired the completed chunk artifact',
        );
        assert.ok(
          calls.some((args) => args.join(' ') === ANDROID_MARKER_REMOVAL),
          'retired the completed native marker',
        );
        assert.equal(
          calls.some((args) => args[1]?.startsWith('kill ')),
          false,
          'the reassigned pid must never be signalled',
        );
        assert.ok(calls.some((args) => args[1]?.startsWith('screenrecord --bit-rate ')));
        assert.equal(fs.existsSync(previousPath), true, 'retirement is device-side only');
      } finally {
        await daemon.close();
      }
    },
  );
});

test('Provider-backed integration Android record start retires evidence stranded by a re-adopted emulator serial', async () => {
  await withAndroidRecordingScenario(
    'agent-device-provider-scenario-android-re-adopted-',
    async (tmpDir) => {
      const calls: string[][] = [];
      const outputPath = path.join(tmpDir, 're-adopted.mp4');
      const remotePath = '/sdcard/agent-device-recording-823456789.mp4';
      const manifest = buildAndroidRecordingManifest({
        outPath: path.join(tmpDir, 'abandoned.mp4'),
        remotePath,
        sessionName: 'parked',
        deviceId: 'emulator-5588',
        chunks: [{ index: 1, remotePath, remotePid: '4004', remoteStartTime: '3766' }],
      });
      const daemon = await createAndroidRecordingScenarioHarness(
        {
          androidAdbProvider: () =>
            createAndroidRecordingProvider({ calls, manifests: [manifest], deadPids: ['4004'] }),
          deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
        },
        tmpDir,
      );
      try {
        const started = await daemon.callCommand('record', ['start', outputPath], {
          platform: 'android',
          serial: PROVIDER_SCENARIO_ANDROID.id,
          recordingScope: 'device',
        });
        assert.equal(assertRpcOk<{ recording?: unknown }>(started).recording, 'started');
        assert.ok(
          calls.some((args) => args.join(' ') === `shell rm -f ${remotePath}`),
          'retired the stranded chunk artifact',
        );
        assert.ok(
          calls.some((args) => args.join(' ') === ANDROID_MARKER_REMOVAL),
          'retired the stranded marker',
        );
        assert.equal(
          calls.some((args) => args[1]?.startsWith('kill ')),
          false,
          'a dead recorder is never signalled',
        );
      } finally {
        await daemon.close();
      }
    },
  );
});

test('Provider-backed integration Android record start retains completed evidence while a replacement recorder writes its path', async () => {
  await withAndroidRecordingScenario(
    'agent-device-provider-scenario-android-foreign-writer-',
    async (tmpDir) => {
      const calls: string[][] = [];
      const outputPath = path.join(tmpDir, 'foreign.mp4');
      const remotePath = '/sdcard/agent-device-recording-723456789.mp4';
      const manifest = buildAndroidRecordingManifest({
        outPath: outputPath,
        remotePath,
        sessionName: 'default',
        chunks: [{ index: 1, remotePath, remotePid: '4004', remoteStartTime: '3766' }],
        completion: {
          backend: 'adb screenrecord',
          outPath: outputPath,
          startedAt: 123456789,
          completedAt: 123456999,
          scope: 'device',
          showTouches: true,
          recordOnlySession: false,
        },
      });
      const daemon = await createAndroidRecordingScenarioHarness(
        {
          androidAdbProvider: () =>
            createAndroidRecordingProvider({
              calls,
              manifests: [manifest],
              reusedPids: [{ pid: '4004', startTime: '9911', role: 'replacement-recorder' }],
            }),
          deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
        },
        tmpDir,
      );
      try {
        assertRpcError(
          await daemon.callCommand('record', ['start', outputPath], {
            platform: 'android',
            serial: PROVIDER_SCENARIO_ANDROID.id,
            recordingScope: 'device',
          }),
          500,
          'DEVICE_IN_USE',
          /another recorder is writing/,
        );
        assert.equal(
          calls.some((args) => args.join(' ') === `shell rm -f ${remotePath}`),
          false,
          'the replacement recorder keeps its artifact',
        );
        assert.equal(
          calls.some((args) => args.join(' ') === ANDROID_MARKER_REMOVAL),
          false,
          'the completed marker is retained',
        );
        assert.equal(
          calls.some((args) => args[1]?.startsWith('kill ')),
          false,
        );
        assert.equal(
          calls.some((args) => args[1]?.startsWith('screenrecord --bit-rate ')),
          false,
        );
      } finally {
        await daemon.close();
      }
    },
  );
});

test('Provider-backed integration Android record start refuses completed evidence whose recorder is alive', async () => {
  await withAndroidRecordingScenario(
    'agent-device-provider-scenario-android-pid-alive-',
    async (tmpDir) => {
      const calls: string[][] = [];
      const outputPath = path.join(tmpDir, 'alive.mp4');
      const remotePath = '/sdcard/agent-device-recording-623456789.mp4';
      const manifest = buildAndroidRecordingManifest({
        outPath: outputPath,
        remotePath,
        sessionName: 'default',
        chunks: [{ index: 1, remotePath, remotePid: '4004', remoteStartTime: '3766' }],
        completion: {
          backend: 'adb screenrecord',
          outPath: outputPath,
          startedAt: 123456789,
          completedAt: 123456999,
          scope: 'device',
          showTouches: true,
          recordOnlySession: false,
        },
      });
      const daemon = await createAndroidRecordingScenarioHarness(
        {
          androidAdbProvider: () =>
            createAndroidRecordingProvider({ calls, manifests: [manifest] }),
          deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
        },
        tmpDir,
      );
      try {
        assertRpcError(
          await daemon.callCommand('record', ['start', outputPath], {
            platform: 'android',
            serial: PROVIDER_SCENARIO_ANDROID.id,
            recordingScope: 'device',
          }),
          500,
          'DEVICE_IN_USE',
          /its recorder is writing/,
        );
        assert.equal(
          calls.some((args) => args[1]?.startsWith('kill ')),
          false,
        );
        assert.equal(
          calls.some((args) => args[1]?.startsWith('screenrecord --bit-rate ')),
          false,
        );
        assert.equal(
          calls.some((args) => args.join(' ') === ANDROID_MARKER_REMOVAL),
          false,
        );
        assert.equal(
          calls.some((args) => args.join(' ') === `shell rm -f ${remotePath}`),
          false,
        );
      } finally {
        await daemon.close();
      }
    },
  );
});

test('Provider-backed integration Android record start reports a recorder the device refuses at startup', async () => {
  await withAndroidRecordingScenario(
    'agent-device-provider-scenario-android-refused-start-',
    async (tmpDir) => {
      const calls: string[][] = [];
      const outputPath = path.join(tmpDir, 'refused.mp4');
      const daemon = await createAndroidRecordingScenarioHarness(
        {
          androidAdbProvider: () =>
            createAndroidRecordingProvider({
              calls,
              refusedStartupMessage: 'Permission denied',
            }),
          deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
        },
        tmpDir,
      );
      try {
        const refused = await daemon.callCommand('record', ['start', outputPath], {
          platform: 'android',
          serial: PROVIDER_SCENARIO_ANDROID.id,
          recordingScope: 'device',
        });
        const data = assertRpcError(
          refused,
          500,
          'COMMAND_FAILED',
          /Android screenrecord exited before it started recording/,
        );
        const details = data.details as Record<string, unknown>;
        assert.equal(details.reason, 'android_screenrecord_startup_failed');
        assert.match(String(details.stderr), /Permission denied/);
        assert.equal(fs.existsSync(outputPath), false);
      } finally {
        await daemon.close();
      }
    },
  );
});

test('Provider-backed integration Android record start reports a recorder that dies after the launch probe', async () => {
  // The launch probe found the pid alive, so only readiness sees the recorder go. The capture file is
  // what still carries the device's verdict, and it stays until readiness settles the chunk.
  await withAndroidRecordingScenario(
    'agent-device-provider-scenario-android-refused-after-probe-',
    async (tmpDir) => {
      const calls: string[][] = [];
      const outputPath = path.join(tmpDir, 'late-refused.mp4');
      const daemon = await createAndroidRecordingScenarioHarness(
        {
          androidAdbProvider: () =>
            createAndroidRecordingProvider({
              calls,
              refusedStartupMessage: 'Permission denied',
              recorderDiesBeforeReadiness: true,
            }),
          deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
        },
        tmpDir,
      );
      try {
        const refused = await daemon.callCommand('record', ['start', outputPath], {
          platform: 'android',
          serial: PROVIDER_SCENARIO_ANDROID.id,
          recordingScope: 'device',
        });
        const data = assertRpcError(
          refused,
          500,
          'COMMAND_FAILED',
          /Android screenrecord exited before it started recording/,
        );
        const details = data.details as Record<string, unknown>;
        assert.equal(details.reason, 'android_screenrecord_startup_failed');
        assert.match(String(details.stderr), /Permission denied/);
        assert.equal(fs.existsSync(outputPath), false);
        // Readiness settled the launch: it read the capture back and removed it, and the settled
        // chunk's discard confirms the file is gone, so the device holds nothing from this start.
        assert.equal(
          calls.some((args) => args.join(' ').startsWith("shell head -c 1000 '/sdcard/")),
          true,
        );
        assert.equal(
          calls.some((args) => args.join(' ') === `shell rm -f ${String(details.remotePath)}.err`),
          true,
        );
      } finally {
        await daemon.close();
      }
    },
  );
});

const BOOT_ENDED_STOP = {
  recording: 'stopped',
  reason: 'boot-ended',
  recorder: 'confirmed',
  artifactStatus: 'unavailable',
  artifacts: [],
  warning:
    'The Android device rebooted and ended the recording. No video was exported. Start a new recording if you still need video.',
};
const RECORDER_BOOT_ID = '6f1e2d3c-0000-4000-8000-000000000001';

/** An Android provider whose device now answers for another completed, unlocked boot. */
function rebootedAndroidProvider(
  provider: AndroidAdbProvider,
  calls: string[][],
): AndroidAdbProvider {
  return {
    exec: async (args, options) => {
      if (args.join(' ').includes('cat /proc/sys/kernel/random/boot_id')) {
        calls.push([...args]);
        return {
          stdout: '1\n\n\n6f1e2d3c-0000-4000-8000-000000000002\n1.00 0.50\n1\n',
          stderr: '',
          exitCode: 0,
        };
      }
      return await provider.exec(args, options);
    },
  };
}

/**
 * A plain reboot keeps the marker and the partial file the killed recorder left, which proves the one
 * chunk lost. A replacement device that never held the marker proves the recorder gone but no chunk
 * lost, so the stop keeps the missing refusal without a cause and removes nothing.
 */
test.each([
  { marker: 'gone', kept: false },
  { marker: 'kept with its partial file', kept: true },
])(
  'Provider-backed integration Android record stop after a later boot whose marker is $marker',
  async ({ kept }) => {
    await withAndroidRecordingScenario(
      'agent-device-provider-scenario-android-boot-ended-',
      async (tmpDir) => {
        const calls: string[][] = [];
        const pulls: PullCall[] = [];
        const outputPath = path.join(tmpDir, 'rebooted.mp4');
        const remotePath = '/sdcard/agent-device-recording-923456789.mp4';
        const manifest = buildAndroidRecordingManifest({
          outPath: outputPath,
          remotePath,
          sessionName: 'default',
        });
        const provider = createAndroidRecordingProvider({
          calls,
          pulls,
          ...(kept
            ? {
                manifests: [manifest],
                deadPids: [manifest.chunks[0]!.remotePid],
                // The recorder died before it wrote the index a player needs.
                onPull: (_remote: string, local: string) => fs.writeFileSync(local, 'partial'),
              }
            : {}),
        });
        const daemon = await createAndroidRecordingScenarioHarness(
          {
            androidAdbProvider: () => rebootedAndroidProvider(provider, calls),
            deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
          },
          tmpDir,
        );
        seedAndroidRecordingResource(daemon, manifest, { recorderBootId: RECORDER_BOOT_ID });
        try {
          if (!kept) {
            assertRpcError(
              await stopAndroidRecording(daemon, outputPath),
              500,
              'COMMAND_FAILED',
              /is missing/,
            );
            assert.equal(
              calls.some((args) => /^shell (rm|kill) /.test(args.join(' '))),
              false,
              'nothing is removed without proof that a chunk was lost',
            );
            assert.deepEqual(pulls, []);
            return;
          }
          assert.deepEqual(
            assertRpcOk(await stopAndroidRecording(daemon, outputPath)),
            BOOT_ENDED_STOP,
          );
          const deviceCallsAfterFirstStop = calls.length;
          assert.deepEqual(
            assertRpcOk(await stopAndroidRecording(daemon, outputPath)),
            BOOT_ENDED_STOP,
          );
          assert.equal(calls.length, deviceCallsAfterFirstStop, 'the retry reads only the record');
          const removals = calls
            .map((args) => args.join(' '))
            .filter((call) => call.startsWith('shell rm ') || call.startsWith('shell kill '));
          assert.deepEqual(
            removals,
            [`shell rm -f ${remotePath}`, ANDROID_MARKER_REMOVAL],
            "only the recording's own marker and file are discarded",
          );
          assert.equal(fs.existsSync(outputPath), false);
          assert.equal(fs.existsSync(collectedRecordingPath(outputPath)), false);
        } finally {
          await daemon.close();
        }
      },
    );
  },
);

/**
 * A reboot can leave the first clip intact and lose the second. The stop must export the surviving
 * video before removing the device files, then replay that export and its warning on a retry.
 */
test('Provider-backed integration Android record stop exports the first clip and warns about the missing second chunk', async () => {
  await withAndroidRecordingScenario(
    'agent-device-provider-scenario-android-two-chunks-',
    async (tmpDir) => {
      const calls: string[][] = [];
      const pulls: PullCall[] = [];
      const outputPath = path.join(tmpDir, 'two-chunks.mp4');
      const first = '/sdcard/agent-device-recording-913456789.mp4';
      const second = '/sdcard/agent-device-recording-913456790.mp4';
      const manifest = buildAndroidRecordingManifest({
        outPath: outputPath,
        remotePath: second,
        sessionName: 'default',
        chunks: [
          { index: 1, remotePath: first, remotePid: '4001', remoteStartTime: '11' },
          { index: 2, remotePath: second, remotePid: '4002', remoteStartTime: '12' },
        ],
      });
      const provider = createAndroidRecordingProvider({
        calls,
        pulls,
        manifests: [manifest],
        deadPids: ['4001', '4002'],
      });
      const daemon = await createAndroidRecordingScenarioHarness(
        {
          androidAdbProvider: () => {
            const rebooted = rebootedAndroidProvider(provider, calls);
            return {
              exec: async (args, options) => {
                if (args.join(' ') === `shell test -e ${second}`) {
                  calls.push([...args]);
                  return { stdout: '', stderr: '', exitCode: 1 };
                }
                if (args[0] === 'shell' && args[1] === 'rm') {
                  assert.deepEqual(fs.readFileSync(outputPath), likelyPlayableMp4Container());
                }
                return await rebooted.exec(args, options);
              },
            };
          },
          deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
        },
        tmpDir,
      );
      seedAndroidRecordingResource(daemon, manifest, { recorderBootId: RECORDER_BOOT_ID });
      try {
        const stopped = await stopAndroidRecording(daemon, outputPath);
        assertRecordingStopped(stopped, outputPath);
        const data = assertRpcOk(stopped);
        assert.ok(typeof data.warning === 'string' && data.warning.includes(second));
        assert.deepEqual(pulls, [
          { remotePath: first, localPath: collectedRecordingPath(outputPath) },
        ]);
        assert.deepEqual(
          calls.map((args) => args.join(' ')).filter((call) => /^shell (rm|kill) /.test(call)),
          [`shell rm -f ${first}`, `shell rm -f ${second}`],
        );
        const deviceCallsAfterFirstStop = calls.length;
        assert.deepEqual(assertRpcOk(await stopAndroidRecording(daemon, outputPath)), data);
        assert.equal(calls.length, deviceCallsAfterFirstStop, 'the retry reads only the record');
        assert.deepEqual(fs.readFileSync(outputPath), likelyPlayableMp4Container());
      } finally {
        await daemon.close();
      }
    },
  );
});

test('Provider-backed integration Android corrupt descriptor is retained without native cleanup', async () => {
  await withAndroidRecordingScenario(
    'agent-device-provider-scenario-android-corrupt-',
    async (tmpDir) => {
      const calls: string[][] = [];
      const manifest = buildAndroidRecordingManifest({
        outPath: path.join(tmpDir, 'corrupt.mp4'),
        remotePath: '/sdcard/agent-device-recording-323456789.mp4',
        sessionName: 'default',
      });
      const daemon = await createAndroidRecordingScenarioHarness(
        {
          androidAdbProvider: () =>
            createAndroidRecordingProvider({ calls, manifests: [manifest] }),
          deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
        },
        tmpDir,
      );
      seedAndroidRecordingResource(daemon, manifest, { descriptor: { malformed: true } });
      try {
        const stopped = await stopAndroidRecording(daemon);
        assertRpcError(stopped, 500, 'COMMAND_FAILED', /cannot be reattached/);
        assert.equal(
          calls.some((args) => args[1]?.includes('agent-device-recording-active.json')),
          false,
        );
        assert.equal(
          fs.existsSync(path.join(daemon.sessionDir(), 'screen-recording.resource.json')),
          true,
        );
      } finally {
        await daemon.close();
      }
    },
  );
});

test('Provider-backed integration Android cleanup-only recovery terminalizes before a second start', async () => {
  await withAndroidRecordingScenario(
    'agent-device-provider-scenario-android-cleanup-',
    async (tmpDir) => {
      const calls: string[][] = [];
      const outputPath = path.join(tmpDir, 'retry.mp4');
      const manifest = buildAndroidRecordingManifest({
        outPath: outputPath,
        remotePath: '/sdcard/agent-device-recording-423456789.mp4',
        sessionName: 'default',
        chunks: [],
        pendingRemotePath: '/sdcard/agent-device-recording-423456789.mp4',
      });
      const provider = createAndroidRecordingProvider({ calls, manifests: [manifest] });
      const daemon = await createAndroidRecordingScenarioHarness(
        {
          androidAdbProvider: () => provider,
          deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
        },
        tmpDir,
      );
      seedAndroidRecordingResource(daemon, manifest);
      try {
        assertRpcError(
          await stopAndroidRecording(daemon),
          500,
          'COMMAND_FAILED',
          /launch was interrupted/,
        );
        const retried = await daemon.callCommand('record', ['start', outputPath], {
          platform: 'android',
          serial: PROVIDER_SCENARIO_ANDROID.id,
          recordingScope: 'device',
        });
        assert.equal(assertRpcOk<{ recording?: unknown }>(retried).recording, 'started');
        assert.ok(calls.some((args) => args[1]?.startsWith('screenrecord --bit-rate ')));
      } finally {
        await daemon.close();
      }
    },
  );
});
