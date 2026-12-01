import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import type { JsonObject } from '@agent-device/contracts/client';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import type { ScreenRecordingCompletion } from '@agent-device/contracts/screen-recording-runtime';
import { createDurableResourceEnvelope } from '../../durable-resource-envelope.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { deviceIdentity } from '@agent-device/kernel/device';
import { mkdtempForTestSync } from '../../tmp-dir.fixtures.ts';
import { screenRecordingResourceStore } from '../screen-recording-resource-store.ts';
import { encodeScreenRecordingCompletionMetadata } from '../screen-recording-session-resource.ts';
import {
  resolveScreenRecordingStopRecovery,
  screenRecordingManifestIsTerminal,
} from '../screen-recording-stop-recovery.ts';
import type { DurableCaptureSessionState } from '../session-state-slice.ts';
import {
  makeCaptureAdmissionSessionStore,
  type CaptureAdmissionSessionStore,
} from './session-store.fixtures.ts';

const SESSION_NAME = 'recording';
const SESSION_DEVICE: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
};

test('a completed manifest with no surviving video serves nothing', async () => {
  const harness = makeHarness();
  await completeRecording(harness);
  fs.rmSync(harness.videoPath);

  expect(resolveScreenRecordingStopRecovery({ ...harness.params, device: SESSION_DEVICE })).toEqual(
    { kind: 'none' },
  );
});

test('a completed manifest hands back the whole stop response it stored', async () => {
  const harness = makeHarness();
  const completion = fullCompletion(harness.videoPath);
  fs.writeFileSync(harness.videoPath, 'mp4');
  writeManifest(harness, encodeScreenRecordingCompletionMetadata(completion));

  expect(
    resolveScreenRecordingStopRecovery({ ...harness.params, device: SESSION_DEVICE }),
  ).toMatchObject({ kind: 'completed', completion });
  expect(screenRecordingManifestIsTerminal(harness.params)).toBe(true);
});

/** The descriptor a physical iOS runner recording writes: it names the file left on the device. */
const RUNNER_DESCRIPTOR_BODY = {
  backend: 'runner',
  outputPath: '/tmp/capture.mp4',
  appBundleId: 'dev.example.app',
  runnerSessionId: 'runner-session',
  runnerAuthority: 'local-lease',
  remotePath: 'tmp/agent-device-recording-1.mp4',
};

test.each(['retirable', 'pending'] as const)(
  'a completed runner manifest whose device file is still %s is refused, and its export kept',
  (nativePathDisposition) => {
    const harness = makeHarness();
    fs.writeFileSync(harness.videoPath, 'mp4');
    writeManifest(
      harness,
      encodeScreenRecordingCompletionMetadata({
        ...fullCompletion(harness.videoPath),
        nativePathDisposition,
      }),
      { descriptorBody: RUNNER_DESCRIPTOR_BODY },
    );

    expect(() =>
      resolveScreenRecordingStopRecovery({ ...harness.params, device: SESSION_DEVICE }),
    ).toThrow(
      expect.objectContaining({
        details: expect.objectContaining({
          reason: 'cleanup-unconfirmed',
          cleanupStatus: 'cleanup-pending',
        }),
      }),
    );
    expect(fs.existsSync(harness.videoPath)).toBe(true);
  },
);

test('a completed manifest from another backend still replays a retirable recorder path', () => {
  const harness = makeHarness();
  fs.writeFileSync(harness.videoPath, 'mp4');
  const completion = {
    ...fullCompletion(harness.videoPath),
    nativePathDisposition: 'retirable' as const,
  };
  writeManifest(harness, encodeScreenRecordingCompletionMetadata(completion));

  expect(
    resolveScreenRecordingStopRecovery({ ...harness.params, device: SESSION_DEVICE }),
  ).toMatchObject({ kind: 'completed', completion });
});

test('a completed manifest whose stored response is damaged serves nothing', async () => {
  const harness = makeHarness();
  const stored = encodeScreenRecordingCompletionMetadata(fullCompletion(harness.videoPath));
  fs.writeFileSync(harness.videoPath, 'mp4');

  const damages: JsonObject[] = [
    { outPath: 0 },
    { clientOutPath: '' },
    { completedAt: 'later' },
    { capturedDurationMs: 'soon' },
    { chunks: [{ index: 'first', path: '/daemon/capture-0.mp4' }] },
    { activeSessionApp: { bundleId: '' } },
    { stopObservation: { recorder: 'confirmed', why: 'identity-unreadable' } },
    { stopObservation: 'confirmed' },
    { nativePathDisposition: 'deleted' },
  ];

  for (const damaged of damages) {
    writeManifest(harness, withStoredCompletion(stored, damaged));
    expect(
      resolveScreenRecordingStopRecovery({ ...harness.params, device: SESSION_DEVICE }),
    ).toEqual({ kind: 'none' });
  }
});

test('a completed manifest with no completion metadata serves nothing', async () => {
  const harness = makeHarness();
  await completeRecording(harness);
  writeManifest(harness, { phase: 'completed' });

  expect(resolveScreenRecordingStopRecovery({ ...harness.params, device: SESSION_DEVICE })).toEqual(
    { kind: 'none' },
  );
});

test('a completed manifest owned by another session is refused', async () => {
  const harness = makeHarness();
  await completeRecording(harness);
  writeManifest(harness, undefined, { sessionId: 'other-session' });

  expect(() =>
    resolveScreenRecordingStopRecovery({ ...harness.params, device: SESSION_DEVICE }),
  ).toThrowError(expect.objectContaining({ details: { reason: 'runtime-contract-invalid' } }));
});

test('a completed manifest bound to another device is refused', async () => {
  const harness = makeHarness();
  await completeRecording(harness);
  writeManifest(harness, undefined, {
    device: deviceIdentity({ ...SESSION_DEVICE, id: 'emulator-5556' }),
  });

  expect(() =>
    resolveScreenRecordingStopRecovery({ ...harness.params, device: SESSION_DEVICE }),
  ).toThrowError(expect.objectContaining({ details: { reason: 'runtime-contract-invalid' } }));
});

test('an open manifest stays available for exact-owner recovery', async () => {
  const harness = makeHarness();
  writeManifest(harness, { phase: 'active' }, { lifecycle: 'open' });

  expect(
    resolveScreenRecordingStopRecovery({ ...harness.params, device: SESSION_DEVICE }),
  ).toMatchObject({ kind: 'open', resourcePath: manifestPath(harness.sessionStore) });
  expect(screenRecordingManifestIsTerminal(harness.params)).toBe(false);
});

test('a session with no recording manifest has nothing to recover', () => {
  const harness = makeHarness();

  expect(resolveScreenRecordingStopRecovery({ ...harness.params, device: SESSION_DEVICE })).toEqual(
    { kind: 'none' },
  );
  expect(screenRecordingManifestIsTerminal(harness.params)).toBe(false);
});

function fullCompletion(outPath: string): ScreenRecordingCompletion {
  return {
    backend: 'simctl',
    outPath,
    startedAt: 1,
    completedAt: 4,
    capturedDurationMs: 3,
    stopObservation: { recorder: 'lost', why: 'owner-session-lost' },
    nativePathDisposition: 'retired',
    scope: 'app',
    showTouches: true,
    recordOnlySession: false,
    clientOutPath: '/workspace/capture.mp4',
    telemetryPath: '/workspace/capture.gesture-telemetry.json',
    warning: 'recording was truncated at the platform limit',
    overlayWarning: 'touch overlay burn-in is only available on macOS hosts',
    activeSessionApp: { bundleId: 'dev.example.app', name: 'Example' },
    chunks: [
      { index: 0, path: '/daemon/capture-0.mp4', clientOutPath: '/workspace/capture-0.mp4' },
      { index: 1, path: '/daemon/capture-1.mp4' },
    ],
  };
}

function withStoredCompletion(metadata: JsonObject, patch: JsonObject): JsonObject {
  const completion = metadata.completion as JsonObject;
  return { ...metadata, completion: { ...completion, ...patch } };
}

function makeHarness() {
  const sessionStore = makeCaptureAdmissionSessionStore<DurableCaptureSessionState>(
    'screen-recording-stop-recovery-',
  );
  const outputDir = mkdtempForTestSync('screen-recording-stop-recovery-output-');
  return {
    sessionStore,
    videoPath: path.join(outputDir, 'capture.mp4'),
    params: { sessionName: SESSION_NAME, sessionStore },
  };
}

type Harness = ReturnType<typeof makeHarness>;

function manifestPath(
  sessionStore: CaptureAdmissionSessionStore<DurableCaptureSessionState>,
): string {
  return screenRecordingResourceStore.resolvePath(sessionStore.resolveSessionDir(SESSION_NAME));
}

async function completeRecording(
  harness: Harness,
  optional: Readonly<{ clientOutPath?: string; telemetryPath?: string }> = {},
) {
  fs.writeFileSync(harness.videoPath, 'mp4');
  const completion = {
    backend: 'adb screenrecord',
    outPath: harness.videoPath,
    startedAt: 1,
    completedAt: 2,
    scope: 'app' as const,
    showTouches: true,
    recordOnlySession: false,
    ...(optional.clientOutPath ? { clientOutPath: optional.clientOutPath } : {}),
    ...(optional.telemetryPath ? { telemetryPath: optional.telemetryPath } : {}),
  };
  writeManifest(harness, encodeScreenRecordingCompletionMetadata(completion));
  return completion;
}

function writeManifest(
  harness: Harness,
  metadata: JsonObject | undefined,
  overrides: {
    sessionId?: string;
    device?: ReturnType<typeof deviceIdentity>;
    lifecycle?: 'open' | 'completed';
    descriptorBody?: JsonObject;
  } = {},
): void {
  screenRecordingResourceStore.write(
    manifestPath(harness.sessionStore),
    createDurableResourceEnvelope({
      resourceKind: 'screen-recording',
      sessionId: overrides.sessionId ?? SESSION_NAME,
      device: overrides.device ?? deviceIdentity(SESSION_DEVICE),
      owner: localRuntimeOwner(SESSION_DEVICE.platform),
      fence: { token: 'screen-recording-fence', generation: 1 },
      lifecycle: overrides.lifecycle ?? 'completed',
      descriptor: { version: 1, body: overrides.descriptorBody ?? { recordingId: 'recording-id' } },
      ...(metadata === undefined ? {} : { metadata }),
    }),
  );
}
