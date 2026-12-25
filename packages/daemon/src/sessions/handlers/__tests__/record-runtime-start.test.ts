import { createScreenRecordingAdmissionLedger } from '@agent-device/capture-kit/screen-recording-admission-ledger';
import { createRequestCanceledError } from '@agent-device/kernel/errors';
import { handleRecordCommand } from '../record-runtime.ts';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { platformRequestScopeFixture } from '../../../__tests__/support/unavailable-device-runtime-gateway.ts';
import path from 'node:path';
import { expect, test } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { makeRecordRuntimeHarness } from './record-runtime.fixtures.ts';

test('record start adopts the runtime pair and projects unchanged response metadata', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-', { appBundleId: 'com.example.app' });
  const outPath = path.join(mkdtempForTestSync('record-runtime-output-'), 'capture.mp4');

  const response = await harness.run(['start', outPath]);

  if (!response.ok) throw new Error(JSON.stringify(response.error));
  expect(response).toMatchObject({
    ok: true,
    data: {
      recording: 'started',
      outPath,
      recordingBackend: 'adb screenrecord',
      recordingScope: 'app',
      showTouches: true,
    },
  });
  expect(harness.runtime.start).toHaveBeenCalledOnce();
  expect(harness.sessionStore.get(harness.sessionName)?.screenRecording?.handle).toBe(
    harness.runtime.handle,
  );
});

test('cancellation during runtime binding prevents starting native recording', async () => {
  const { runtime, sessionName, sessionStore } = makeRecordRuntimeHarness('record-start-canceled-');
  let canceled = false;
  const response = await handleRecordCommand({
    req: { token: 't', session: sessionName, command: 'record', positionals: ['start'] },
    sessionName,
    sessionStore,
    platformServices: daemonPlatformServicesFixture(),
    bindDevice: async (device, use) => {
      const binding = await runtime.bindDevice(device, use);
      canceled = true;
      return binding;
    },
    bindExactDevice: runtime.bindExactDevice,
    admissionLedger: createScreenRecordingAdmissionLedger(),
    requestScope: platformRequestScopeFixture(),
    retainDeviceExecutionLock: async () => {},
    throwIfCanceled: () => {
      if (canceled) throw createRequestCanceledError();
    },
  });
  expect(response).toMatchObject({ ok: false, error: { details: { reason: 'request_canceled' } } });
  expect(runtime.start).not.toHaveBeenCalled();
  expect(sessionStore.get(sessionName)?.screenRecording).toBeUndefined();
});

test('record start preserves the requested path while the runtime receives the expanded native path', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-relative-output-');
  const cwd = mkdtempForTestSync('record-runtime-relative-output-cwd-');

  const response = await harness.run(['start', 'capture.mp4'], { cwd });

  expect(response).toMatchObject({ ok: true, data: { outPath: 'capture.mp4' } });
  expect(harness.runtime.start).toHaveBeenCalledWith(
    expect.objectContaining({ outputPath: path.join(cwd, 'capture.mp4') }),
  );
});

test('record start without a path records a remote caller default on the daemon host', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-remote-default-');

  const response = await harness.run(['start'], {
    cwd: '/client/project',
    clientArtifactPaths: { outPath: '/client/project/recording-1' },
  });

  expect(response).toMatchObject({
    ok: true,
    data: { outPath: '/client/project/recording-1.mp4' },
  });
  const [input] = harness.runtime.start.mock.calls[0]!;
  expect(path.dirname(input.outputPath)).toBe(
    harness.sessionStore.resolveSessionDir(harness.sessionName),
  );
  expect(path.basename(input.outputPath)).toMatch(/^recording-[a-f0-9-]{36}\.mp4$/);
  expect(input.clientOutputPath).toBe('/client/project/recording-1.mp4');
});

test.each(['linux', 'vega'] as const)(
  'record start on %s reports public unsupported guidance',
  async (platform) => {
    const harness = makeRecordRuntimeHarness(`record-runtime-${platform}-unsupported-`, {
      platform,
      runtime: {
        screenRecordingStartFact: {
          available: false,
          reason: 'unsupported-platform-leaf',
        },
      },
    });

    const response = await harness.run(['start', 'capture.mp4']);

    expect(response).toMatchObject({
      ok: false,
      error: {
        code: 'UNSUPPORTED_OPERATION',
        message: 'record is not supported on this device',
        hint: 'Select an Apple, Android, physical HarmonyOS, or web target that supports screen recording.',
        details: { reason: 'unsupported-platform-leaf' },
      },
    });
    expect(harness.runtime.start).not.toHaveBeenCalled();
  },
);

test('record stop skips the overlay only when it carries --hide-touches', async () => {
  for (const [flags, calls] of [
    [{}, 0],
    [{ hideTouches: true }, 1],
  ] as const) {
    const harness = makeRecordRuntimeHarness('record-runtime-stop-hide-touches-', {
      appBundleId: 'com.example.app',
    });
    const outPath = path.join(mkdtempForTestSync('record-runtime-output-'), 'capture.mp4');
    await harness.run(['start', outPath]);

    const response = await harness.run(['stop'], undefined, flags);

    expect(response).toMatchObject({ ok: true });
    expect(harness.runtime.handle.skipOverlay).toHaveBeenCalledTimes(calls);
  }
});

test('record mark stamps a marker on the active recording and refuses inactive or blank marks', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-mark-', {
    appBundleId: 'com.example.app',
  });

  expect(await harness.run(['mark', 'before-start'])).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGS', message: 'no active recording' },
  });
  expect(harness.runtime.handle.appendMarker).not.toHaveBeenCalled();

  const outPath = path.join(mkdtempForTestSync('record-runtime-output-'), 'capture.mp4');
  await harness.run(['start', outPath]);

  expect(await harness.run(['mark', '   '])).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGS', message: 'record mark requires a non-empty label' },
  });
  expect(harness.runtime.handle.appendMarker).not.toHaveBeenCalled();

  const marked = await harness.run(['mark', 'checkout', 'complete']);
  expect(marked).toMatchObject({
    ok: true,
    data: { recording: 'marked', label: 'checkout complete', tMs: expect.any(Number) },
  });
  const firstTMs = (marked as { ok: true; data: { tMs: number } }).data.tMs;
  expect(harness.runtime.handle.appendMarker).toHaveBeenCalledWith({
    label: 'checkout complete',
    tMs: firstTMs,
  });

  const second = await harness.run(['mark', 'receipt']);
  expect(second).toMatchObject({
    ok: true,
    data: { recording: 'marked', label: 'receipt', tMs: expect.any(Number) },
  });
  expect((second as { ok: true; data: { tMs: number } }).data.tMs).toBeGreaterThanOrEqual(firstTMs);
});
