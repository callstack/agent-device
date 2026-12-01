import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import type { FinishOutcome } from '@agent-device/contracts/durable-resource';
import type { ScreenRecordingCompletion } from '@agent-device/contracts/screen-recording-runtime';
import { createScreenRecordingAdmissionLedger } from '@agent-device/capture-kit/screen-recording-admission-ledger';
import { handleRecordCommand } from '../record-runtime.ts';
import { expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { webSessionDevice, type WebSessionIdentity } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { ensureDeviceReady } from '../../../core/device/device-ready.ts';
import {
  clearRequestAbortRegistration,
  registerRequestAbort,
  throwIfRequestExecutionDeadlineExceeded,
  withRequestDeadline,
} from '@agent-device/host-kit/request';
import { screenRecordingResourceStore } from '@agent-device/capture-kit/screen-recording-resource-store';
import { createScreenRecordingRecoveryControl } from '@agent-device/capture-kit/screen-recording-recovery';
import { screenRecordingDurableResource } from '@agent-device/capture-kit/screen-recording-session-resource';
import { screenRecordingRecoveryUse } from '@agent-device/contracts/screen-recording-runtime-plan';
import { LeaseRegistry } from '../../../resources/lease-registry.ts';
import { leaseVerifier } from '../../../resources/artifact-tracking.ts';
import { captureOutputLeaseVerifier } from '../../../core/capture-output-ownership.ts';
import {
  expectDecodedCompletedRecording,
  makeRecordRuntimeHarness,
  recordingResourcePath,
} from './record-runtime.fixtures.ts';

// The stop lane WITHOUT a held session resolves through the selection dispatch. The double acts
// like a multi-device host: it answers only requests that state the recorded identity (or the
// linux family), so a lane that swept the host's flags instead of resolving from the manifest
// gets the ambiguity such a host really returns.
const RESTART_RECORDED_DEVICE = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
} as const;
const APPLE_RECORDED_DEVICE = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'IOS-UDID-1',
  name: 'iPhone 17 Pro',
  kind: 'simulator',
  target: 'mobile',
} as const;
const FLAGLESS_RECORDED_DEVICE = {
  platform: 'linux',
  id: 'linux',
  name: 'Linux',
  kind: 'device',
  target: 'desktop',
} as const;
const WEB_HOST = {
  platform: 'web',
  id: 'agent-browser-chrome',
  name: 'Agent Browser Chrome',
  kind: 'device',
  target: 'desktop',
} as const;
const resolveTargetDeviceMock = vi.fn(
  async (
    flags: Record<string, string | undefined> = {},
    options: { webSession?: WebSessionIdentity } = {},
  ) => {
    if (flags.serial === RESTART_RECORDED_DEVICE.id || flags.udid === RESTART_RECORDED_DEVICE.id) {
      return { ...RESTART_RECORDED_DEVICE };
    }
    if (flags.udid === APPLE_RECORDED_DEVICE.id) return { ...APPLE_RECORDED_DEVICE };
    if (flags.platform === 'linux') return { ...FLAGLESS_RECORDED_DEVICE };
    if (flags.platform === 'web') {
      return options.webSession ? webSessionDevice(WEB_HOST, options.webSession) : { ...WEB_HOST };
    }
    throw new AppError('AMBIGUOUS_MATCH', 'Multiple attached devices detected');
  },
);
vi.mock('@agent-device/device-selection/dispatch-resolve', () => ({
  resolveTargetDevice: (...args: unknown[]) =>
    resolveTargetDeviceMock(...(args as Parameters<typeof resolveTargetDeviceMock>)),
}));

test('record stop after a daemon restart replays the completed export for the named session', async () => {
  // The #3674 state itself: sessions are memory-only, so a restart drops `recording`, while the
  // on-disk manifest survives. The caller still names the session (the only address that finds
  // the manifest at all), and `help record` promises the completed recording on that stop — even
  // on a host whose unconstrained resolution would answer AMBIGUOUS_MATCH.
  const harness = makeRecordRuntimeHarness('record-runtime-restart-stop-');
  const outPath = path.join(
    mkdtempForTestSync('record-runtime-restart-stop-output-'),
    'capture.mp4',
  );
  fs.writeFileSync(outPath, 'mp4');
  await harness.run(['start', outPath]);
  await harness.run(['stop']);
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected the stopped recording session');
  harness.sessionStore.retire(ref);
  resolveTargetDeviceMock.mockClear();

  const recovered = await harness.run(['stop'], { sessionExplicit: true });

  expect(recovered).toMatchObject({
    ok: true,
    data: { recording: 'stopped', outPath, recordingBackend: 'adb screenrecord' },
  });
  // The recovery re-resolves the manifest's exact device, never an unconstrained sweep.
  expect(resolveTargetDeviceMock).toHaveBeenCalledWith(
    expect.objectContaining({ serial: 'emulator-5554' }),
    expect.objectContaining({ env: process.env }),
  );
});

async function completeLeasedRecording(prefix: string) {
  const lease = new LeaseRegistry().allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-a',
    leaseBackend: 'android-instance',
  });
  const harness = makeRecordRuntimeHarness(prefix);
  const outPath = path.join(mkdtempForTestSync(`${prefix}output-`), 'capture.mp4');
  fs.writeFileSync(outPath, 'mp4');
  await harness.run(['start', outPath], undefined, undefined, { admittedLease: lease });
  await harness.run(['stop'], undefined, undefined, { admittedLease: lease });
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected the stopped recording session');
  harness.sessionStore.retire(ref);
  const replay = async (leaseId?: string) =>
    await harness.run(['stop'], { sessionExplicit: true, ...(leaseId ? { leaseId } : {}) });
  return { harness, leaseId: lease.leaseId, outPath, replay };
}

const LEASE_OUTPUT_REFUSAL = {
  ok: false,
  error: { code: 'UNAUTHORIZED', details: { reason: 'LEASE_OUTPUT_MISMATCH', field: 'leaseId' } },
};

test('a completed leased export replays to the lease id that started it, with no active lease', async () => {
  const { harness, leaseId, outPath, replay } = await completeLeasedRecording(
    'record-runtime-replay-lease-',
  );
  const manifest = fs.readFileSync(
    recordingResourcePath(harness.sessionStore, harness.sessionName),
    'utf8',
  );
  expect(manifest).not.toContain(leaseId);

  expect(await replay('f'.repeat(32))).toMatchObject(LEASE_OUTPUT_REFUSAL);
  expect(await replay()).toMatchObject(LEASE_OUTPUT_REFUSAL);

  // The lease ended with its session. The replay names it, and no request is admitted under it.
  const replayed = await replay(leaseId.toUpperCase());
  expect(replayed).toMatchObject({ ok: true, data: { recording: 'stopped', outPath } });
  // The export stays with the lease of the manifest when the response is registered.
  expect(replayed.ok && captureOutputLeaseVerifier(replayed.data!)).toBe(leaseVerifier(leaseId));
});

test('a completed remote export whose manifest names no owner is not replayed', async () => {
  const { harness, leaseId, replay } = await completeLeasedRecording(
    'record-runtime-replay-legacy-',
  );
  const resourcePath = recordingResourcePath(harness.sessionStore, harness.sessionName);
  const record = screenRecordingResourceStore.read(resourcePath);
  if (record.status !== 'decoded') throw new Error('Expected decoded recording manifest');
  // A manifest as an earlier release wrote it: a remote export, and no lease or its absence.
  const { remoteCaptureLease: _owner, ...metadata } = record.envelope.metadata ?? {};
  screenRecordingResourceStore.write(resourcePath, {
    ...record.envelope,
    metadata: { ...metadata, remoteCaptureOutput: true },
  });

  expect(await replay(leaseId)).toMatchObject(LEASE_OUTPUT_REFUSAL);
  expect(await replay()).toMatchObject(LEASE_OUTPUT_REFUSAL);
});

test('record stop recovery after a daemon restart keeps the request host-scoping selectors', async () => {
  // --android-device-allowlist says WHERE to look, not which device. A recovery that dropped it
  // would resolve (or fail) outside the allowlist the recording was started under.
  const harness = makeRecordRuntimeHarness('record-runtime-restart-stop-scoping-');
  const outPath = path.join(
    mkdtempForTestSync('record-runtime-restart-stop-scoping-output-'),
    'capture.mp4',
  );
  fs.writeFileSync(outPath, 'mp4');
  expect(
    await harness.run(['start', outPath], undefined, { androidDeviceAllowlist: 'emulator-5554' }),
  ).toMatchObject({ ok: true });
  expect(await harness.run(['stop'])).toMatchObject({ ok: true });
  expectDecodedCompletedRecording(harness.sessionStore, harness.sessionName);
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected the stopped recording session');
  harness.sessionStore.retire(ref);
  resolveTargetDeviceMock.mockClear();

  const recovered = await harness.run(
    ['stop'],
    { sessionExplicit: true },
    {
      androidDeviceAllowlist: 'emulator-5554',
    },
  );

  expect(recovered).toMatchObject({
    ok: true,
    data: { recording: 'stopped', outPath },
  });
  expect(resolveTargetDeviceMock).toHaveBeenCalledWith(
    expect.objectContaining({
      serial: 'emulator-5554',
      androidDeviceAllowlist: 'emulator-5554',
    }),
    expect.objectContaining({ env: process.env }),
  );
});

test('record stop recovery on an Apple manifest keeps the request simulator-device-set', async () => {
  // The apple-family twin of the allowlist pin: --ios-simulator-device-set scopes where an Apple
  // recovery may look, and the identity it re-states is the udid.
  const harness = makeRecordRuntimeHarness('record-runtime-restart-stop-ios-set-', {
    platform: 'apple',
  });
  const outPath = path.join(
    mkdtempForTestSync('record-runtime-restart-stop-ios-set-output-'),
    'capture.mp4',
  );
  fs.writeFileSync(outPath, 'mp4');
  expect(
    await harness.run(['start', outPath], undefined, { iosSimulatorDeviceSet: '/sets/qa.set' }),
  ).toMatchObject({ ok: true });
  expect(await harness.run(['stop'])).toMatchObject({ ok: true });
  expectDecodedCompletedRecording(harness.sessionStore, harness.sessionName);
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected the stopped recording session');
  harness.sessionStore.retire(ref);
  resolveTargetDeviceMock.mockClear();

  const recovered = await harness.run(
    ['stop'],
    { sessionExplicit: true },
    {
      iosSimulatorDeviceSet: '/sets/qa.set',
    },
  );

  expect(recovered).toMatchObject({ ok: true, data: { recording: 'stopped', outPath } });
  expect(resolveTargetDeviceMock).toHaveBeenCalledWith(
    expect.objectContaining({
      platform: 'apple',
      udid: 'IOS-UDID-1',
      iosSimulatorDeviceSet: '/sets/qa.set',
    }),
    expect.objectContaining({ env: process.env }),
  );
});

test('record stop recovery carries the request lease and discovery context', async () => {
  // Lease fields say WHO may see the inventory, not WHICH device; a recovery that resolved
  // without them would look outside the lease the recording was started under.
  const harness = makeRecordRuntimeHarness('record-runtime-restart-stop-lease-');
  const outPath = path.join(
    mkdtempForTestSync('record-runtime-restart-stop-lease-output-'),
    'capture.mp4',
  );
  fs.writeFileSync(outPath, 'mp4');
  const leaseFlags = {
    leaseId: 'a'.repeat(32),
    leaseProvider: 'proxy',
    deviceKey: 'android:mobile:emulator-5554',
    clientId: 'client-1',
  };
  expect(await harness.run(['start', outPath], undefined, { ...leaseFlags })).toMatchObject({
    ok: true,
  });
  expect(await harness.run(['stop'])).toMatchObject({ ok: true });
  expectDecodedCompletedRecording(harness.sessionStore, harness.sessionName);
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected the stopped recording session');
  harness.sessionStore.retire(ref);
  resolveTargetDeviceMock.mockClear();

  const recovered = await harness.run(['stop'], { sessionExplicit: true }, { ...leaseFlags });

  expect(recovered).toMatchObject({ ok: true, data: { recording: 'stopped', outPath } });
  expect(resolveTargetDeviceMock).toHaveBeenCalledWith(
    expect.objectContaining(leaseFlags),
    expect.objectContaining({ env: process.env }),
  );
});

test('record stop recovery for a family without identity flags resolves under the manifest family', async () => {
  // A linux manifest names no identity flag the request could restate. The recovery still must
  // not sweep the host from the request's (empty) flags: it asks for the manifest's family, and
  // the double answers only such family-scoped requests.
  const harness = makeRecordRuntimeHarness('record-runtime-restart-stop-flagless-', {
    platform: 'linux',
  });
  const outPath = path.join(
    mkdtempForTestSync('record-runtime-restart-stop-flagless-output-'),
    'capture.mp4',
  );
  fs.writeFileSync(outPath, 'mp4');
  expect(await harness.run(['start', outPath])).toMatchObject({ ok: true });
  expect(await harness.run(['stop'])).toMatchObject({ ok: true });
  expectDecodedCompletedRecording(harness.sessionStore, harness.sessionName);
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected the stopped recording session');
  harness.sessionStore.retire(ref);
  resolveTargetDeviceMock.mockClear();

  const recovered = await harness.run(['stop'], { sessionExplicit: true });

  expect(recovered).toMatchObject({ ok: true, data: { recording: 'stopped', outPath } });
  expect(resolveTargetDeviceMock).toHaveBeenCalledWith(
    expect.objectContaining({ platform: 'linux' }),
    expect.objectContaining({ env: process.env }),
  );
});

test('record stop for a named session with no decodable manifest refuses on the session', async () => {
  // No manifest means there is nothing to recover from and nothing to take a device from: the
  // answer is the named-session refusal, and the host is never swept for a device.
  const harness = makeRecordRuntimeHarness('record-runtime-restart-stop-no-manifest-');
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected the published session');
  harness.sessionStore.retire(ref);

  const response = await harness.run(['stop'], { sessionExplicit: true });

  expect(response).toMatchObject({
    ok: false,
    error: { code: 'SESSION_NOT_FOUND', details: { reason: 'named_session_not_found' } },
  });
  expect(resolveTargetDeviceMock).not.toHaveBeenCalled();
});

test('a named stop recovery keeps failing closed when the manifest names another session', async () => {
  // The manifest-first lane reads the envelope before resolving, so the session proof must stay
  // on the served path: a manifest whose sessionId belongs to another address never answers.
  const harness = makeRecordRuntimeHarness('record-runtime-restart-stop-cross-session-', {
    sessionName: 'recording-a',
  });
  const outPath = path.join(
    mkdtempForTestSync('record-runtime-restart-stop-cross-session-output-'),
    'capture.mp4',
  );
  fs.writeFileSync(outPath, 'mp4');
  await harness.run(['start', outPath]);
  await harness.run(['stop']);
  const resourcePath = recordingResourcePath(harness.sessionStore, harness.sessionName);
  const record = screenRecordingResourceStore.read(resourcePath);
  if (record.status !== 'decoded') throw new Error('Expected decoded recording manifest');
  screenRecordingResourceStore.write(resourcePath, {
    ...record.envelope,
    sessionId: 'recording-b',
  });
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected the stopped recording session');
  harness.sessionStore.retire(ref);

  const response = await harness.run(['stop'], { sessionExplicit: true });

  expect(response).toMatchObject({
    ok: false,
    error: { code: 'COMMAND_FAILED', details: { reason: 'runtime-contract-invalid' } },
  });
});

test('record stop after a daemon restart answers an explicitly targeted request from its device', async () => {
  // The closest positive: the same unheld named session, but the request states the very device
  // the manifest names, so the selector lane serves the recovery — the stated target still wins.
  const harness = makeRecordRuntimeHarness('record-runtime-restart-stop-targeted-');
  const outPath = path.join(
    mkdtempForTestSync('record-runtime-restart-stop-targeted-output-'),
    'capture.mp4',
  );
  fs.writeFileSync(outPath, 'mp4');
  await harness.run(['start', outPath]);
  await harness.run(['stop']);
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected the stopped recording session');
  harness.sessionStore.retire(ref);

  const recovered = await harness.run(
    ['stop'],
    { sessionExplicit: true },
    {
      platform: 'android',
      serial: 'emulator-5554',
    },
  );

  expect(recovered).toMatchObject({
    ok: true,
    data: { recording: 'stopped', outPath, recordingBackend: 'adb screenrecord' },
  });
});

test('record start after a daemon restart still refuses the named missing session', async () => {
  // The sibling direction of the restart pair: start has no manifest to recover, so the
  // named-session refusal keeps its priority for it.
  const harness = makeRecordRuntimeHarness('record-runtime-restart-start-');
  const outPath = path.join(
    mkdtempForTestSync('record-runtime-restart-start-output-'),
    'capture.mp4',
  );
  await harness.run(['start', outPath]);
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected the live recording session');
  harness.sessionStore.retire(ref);
  resolveTargetDeviceMock.mockClear();

  const response = await harness.run(['start', outPath], { sessionExplicit: true });

  expect(response).toMatchObject({
    ok: false,
    error: { code: 'SESSION_NOT_FOUND', details: { reason: 'named_session_not_found' } },
  });
  expect(harness.runtime.start).toHaveBeenCalledOnce();
  // A start has no manifest to recover from, so the refusal answers before any device is sought.
  expect(resolveTargetDeviceMock).not.toHaveBeenCalled();
});

test('record stop with a live handle binds no runtime and terminalizes the durable record', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-live-stop-');
  const outPath = path.join(mkdtempForTestSync('record-runtime-live-stop-output-'), 'capture.mp4');
  await harness.run(['start', outPath]);

  const stopped = await harness.run(['stop']);

  expect(stopped).toMatchObject({
    ok: true,
    data: { recording: 'stopped', outPath, recordingBackend: 'adb screenrecord' },
  });
  expect(harness.runtime.finish).toHaveBeenCalledOnce();
  expect(harness.runtime.bindExactDeviceCalls).not.toHaveBeenCalled();
  expect(harness.sessionStore.get(harness.sessionName)?.screenRecording).toBeUndefined();
});

test('record stop keeps a finish failure primary and preserves the recording for its retry', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-failed-live-stop-', {
    runtime: { finishError: new Error('final copy failed') },
  });
  await harness.run(['start', 'failed-copy.mp4']);

  const stopped = await harness.run(['stop']);

  expect(stopped).toMatchObject({
    ok: false,
    error: { code: 'UNKNOWN', message: 'final copy failed' },
  });
  expect(harness.runtime.finish).toHaveBeenCalledOnce();
  expect(harness.runtime.forceCleanup).not.toHaveBeenCalled();
  expect(harness.sessionStore.get(harness.sessionName)?.screenRecording).toBeDefined();
  expect(
    screenRecordingResourceStore.read(
      recordingResourcePath(harness.sessionStore, harness.sessionName),
    ),
  ).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'open', metadata: { phase: 'completing' } },
  });

  await expect(harness.run(['stop'])).resolves.toMatchObject({
    ok: false,
    error: { message: 'final copy failed' },
  });
  expect(harness.runtime.finish).toHaveBeenCalledTimes(2);
});

test('record stop whose native removal is pending keeps the recording and completes on retry', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-pending-live-stop-');
  const outPath = path.join(mkdtempForTestSync('record-runtime-pending-output-'), 'capture.mp4');
  await harness.run(['start', outPath]);
  const pending: FinishOutcome<ScreenRecordingCompletion> = {
    status: 'cleanup-pending',
    reason: 'cleanup-unconfirmed',
    message: 'The recording was exported, but its device file is still there.',
  };
  // The fixture's finish is typed by its completed answer; this stop answers pending once.
  harness.runtime.finish.mockImplementationOnce(async () => pending as never);

  await expect(harness.run(['stop'])).resolves.toMatchObject({
    ok: false,
    error: { details: { reason: 'cleanup-unconfirmed', cleanupStatus: 'cleanup-pending' } },
  });
  expect(harness.runtime.forceCleanup).not.toHaveBeenCalled();
  expect(harness.sessionStore.get(harness.sessionName)?.screenRecording).toBeDefined();
  expect(
    screenRecordingResourceStore.read(
      recordingResourcePath(harness.sessionStore, harness.sessionName),
    ),
  ).toMatchObject({
    envelope: { lifecycle: 'open', metadata: { cleanupStatus: 'cleanup-pending' } },
  });

  await expect(harness.run(['stop'])).resolves.toMatchObject({
    ok: true,
    data: { recording: 'stopped', outPath },
  });
  expect(harness.runtime.finish).toHaveBeenCalledTimes(2);
  expect(harness.sessionStore.get(harness.sessionName)?.screenRecording).toBeUndefined();
});

test('record stop after daemon-state loss reattaches only through the persisted exact owner', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-recovered-stop-', {
    runtime: { reattachActive: true },
  });
  const outPath = path.join(
    mkdtempForTestSync('record-runtime-recovered-stop-output-'),
    'capture.mp4',
  );
  await harness.run(['start', outPath]);
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected adopted recording session');
  harness.sessionStore.update(ref, { screenRecording: undefined });

  const stopped = await harness.run(['stop']);

  expect(stopped).toMatchObject({ ok: true, data: { recording: 'stopped', outPath } });
  expect(harness.runtime.bindExactDeviceCalls).toHaveBeenCalledOnce();
  expect(harness.runtime.reattach).toHaveBeenCalledOnce();
  expect(harness.runtime.finish).toHaveBeenCalledOnce();
});

/**
 * A user stop never disposes of a recording it could not reattach: the record stays open for a retry,
 * and only a dead owner's recovery, such as the next start's, may discard it.
 */
test('record stop keeps a recording it cannot reattach and starts no replacement', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-cleanup-only-stop-', {
    recordOnlySession: true,
    runtime: { reattachUnreattachable: true },
  });
  const outPath = path.join(
    mkdtempForTestSync('record-runtime-cleanup-only-output-'),
    'capture.mp4',
  );
  await harness.run(['start', outPath]);
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected adopted recording session');
  harness.sessionStore.update(ref, { screenRecording: undefined });

  const stopped = await harness.run(['stop']);

  expect(stopped).toMatchObject({
    ok: false,
    error: {
      code: 'COMMAND_FAILED',
      details: { reason: 'transport-not-reattachable' },
      // A refusal the runtime gives no next step for keeps the retry hint.
      hint: expect.stringContaining('retry stop'),
    },
  });
  expect(harness.runtime.cleanup).not.toHaveBeenCalled();
  expect(
    screenRecordingResourceStore.read(
      recordingResourcePath(harness.sessionStore, harness.sessionName),
    ),
  ).toMatchObject({ status: 'decoded', envelope: { lifecycle: 'open' } });
  expect(harness.runtime.start).toHaveBeenCalledOnce();
});

test('record stop rejects a cross-session recovery manifest before exact-owner binding', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-cross-session-', {
    sessionName: 'recording-a',
    runtime: { reattachActive: true },
  });
  const outPath = path.join(
    mkdtempForTestSync('record-runtime-cross-session-output-'),
    'capture.mp4',
  );
  await harness.run(['start', outPath]);
  const resourcePath = recordingResourcePath(harness.sessionStore, harness.sessionName);
  const record = screenRecordingResourceStore.read(resourcePath);
  if (record.status !== 'decoded') throw new Error('Expected decoded recording manifest');
  screenRecordingResourceStore.write(resourcePath, {
    ...record.envelope,
    sessionId: 'recording-b',
  });
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected adopted recording session');
  harness.sessionStore.update(ref, { screenRecording: undefined });

  const stopped = await harness.run(['stop']);

  expect(stopped).toMatchObject({
    ok: false,
    error: { code: 'COMMAND_FAILED', details: { reason: 'runtime-contract-invalid' } },
  });
  expect(harness.runtime.bindExactDeviceCalls).not.toHaveBeenCalled();
});

test('record stop returns the export whose response never reached the caller', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-replayed-stop-');
  const outPath = writeRecording('record-runtime-replayed-stop-output-');
  await harness.run(['start', outPath]);
  await harness.run(['stop']);

  const recovered = await harness.run(['stop']);

  expect(recovered).toMatchObject({
    ok: true,
    data: { recording: 'stopped', outPath, recordingBackend: 'adb screenrecord' },
  });
  expect(harness.runtime.finish).toHaveBeenCalledOnce();
  expect(harness.runtime.bindExactDeviceCalls).not.toHaveBeenCalled();
});

test('a recovered stop keeps the caller-side output path that makes it downloadable', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-replayed-remote-stop-');
  const cwd = mkdtempForTestSync('record-runtime-replayed-remote-stop-output-');
  const outPath = path.join(cwd, 'capture.mp4');
  fs.writeFileSync(outPath, 'mp4');
  await harness.run(['start', outPath], {
    cwd,
    clientArtifactPaths: { outPath: '/client/capture.mp4' },
  });
  await harness.run(['stop'], { cwd });

  const recovered = await harness.run(['stop'], { cwd });

  expect(recovered).toMatchObject({
    ok: true,
    data: {
      recording: 'stopped',
      outPath,
      artifacts: [{ field: 'outPath', path: outPath, localPath: '/client/capture.mp4' }],
    },
  });
});

test('a recovered stop does not record a second session stop action', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-replayed-stop-action-');
  const outPath = writeRecording('record-runtime-replayed-stop-action-output-');
  await harness.run(['start', outPath]);
  await harness.run(['stop']);

  await harness.run(['stop']);

  const actions = harness.sessionStore.get(harness.sessionName)?.actions ?? [];
  expect(actions.filter((action) => action.positionals[0] === 'stop')).toHaveLength(1);
});

test('record stop reports no active recording once a completed export is gone', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-deleted-stop-');
  const outPath = writeRecording('record-runtime-deleted-stop-output-');
  await harness.run(['start', outPath]);
  await harness.run(['stop']);
  fs.rmSync(outPath);

  const recovered = await harness.run(['stop']);

  expect(recovered).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGS', message: 'no active recording' },
  });
  expect(harness.runtime.bindExactDeviceCalls).not.toHaveBeenCalled();
});

function writeRecording(prefix: string): string {
  const outPath = path.join(mkdtempForTestSync(prefix), 'capture.mp4');
  fs.writeFileSync(outPath, 'mp4');
  return outPath;
}

test('live record stop writes its action under the captured scoped address after rebuilding the record', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-scoped-stop-', {
    sessionName: 'cwd:0123456789abcdef:default',
  });
  harness.session.name = 'default';
  await expect(harness.run(['start', 'capture.mp4'])).resolves.toMatchObject({ ok: true });
  await expect(harness.run(['stop'])).resolves.toMatchObject({ ok: true });
  await harness.sessionStore.flushEvents();
  expect(
    harness.sessionStore
      .readEvents(harness.sessionStore.lookup(harness.sessionName)!)
      .events.filter((event) => event.kind === 'action.recorded'),
  ).toHaveLength(2);
  expect(harness.sessionStore.lookup('default')).toBeUndefined();
});

test('a sessionless web record start resolves the session device of its request, never the host', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-web-sessionless-', {
    device: webSessionDevice(WEB_HOST, { name: 'recording' }),
  });
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected the harness session');
  harness.sessionStore.retire(ref);
  resolveTargetDeviceMock.mockClear();
  const outPath = path.join(mkdtempForTestSync('record-runtime-web-sessionless-out-'), 'web.webm');

  const started = await harness.run(['start', outPath], undefined, {
    platform: 'web',
    recordingScope: 'device',
  });

  expect(started).toMatchObject({ ok: true });
  expect(resolveTargetDeviceMock).toHaveBeenCalledWith(
    expect.objectContaining({ platform: 'web' }),
    expect.objectContaining({ webSession: { name: harness.sessionName } }),
  );
  // The mock answers the host unless the request names a web session, so a host-bound start fails.
  await expect(resolveTargetDeviceMock.mock.results[0]?.value).resolves.toMatchObject({
    id: webSessionDevice(WEB_HOST, { name: harness.sessionName }).id,
  });
});

test.each([false, true])(
  'recovery readiness enforces its own cutoff while the caller stays live (deliver timer=%s)',
  async (deliverTimer) => {
    const harness = makeRecordRuntimeHarness('record-runtime-readiness-deadline-', {
      device: { ...RESTART_RECORDED_DEVICE, id: `record-recovery-readiness-${deliverTimer}` },
      runtime: { reattachActive: true },
    });
    const outPath = path.join(
      mkdtempForTestSync('record-recovery-readiness-output-'),
      'capture.mp4',
    );
    await harness.run(['start', outPath]);
    harness.sessionStore.retire(harness.sessionStore.lookup(harness.sessionName)!);
    resolveTargetDeviceMock.mockResolvedValueOnce(harness.session.device);
    const requestId = `record-recovery-request-${deliverTimer}`;
    const registration = registerRequestAbort(requestId)!;
    const caller = registration.controller;
    let beginReadiness!: () => void;
    const started = new Promise<void>((resolve) => {
      beginReadiness = resolve;
    });
    let releaseReadiness!: (value: boolean) => void;
    let readinessAborted = false;
    let readinessSignal: AbortSignal | undefined;
    const ensureLocalDeviceReady = vi.fn(
      async (_device: typeof harness.session.device, signal: AbortSignal) =>
        await new Promise<boolean>((resolve, reject) => {
          readinessSignal = signal;
          releaseReadiness = resolve;
          signal.addEventListener(
            'abort',
            () => {
              readinessAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
          beginReadiness();
        }),
    );
    vi.useFakeTimers();
    const result = withRequestDeadline(
      requestId,
      60_000,
      async () =>
        await handleRecordCommand({
          req: {
            token: 'token',
            command: 'record',
            session: harness.sessionName,
            positionals: ['stop'],
            meta: { sessionExplicit: true },
          },
          sessionName: harness.sessionName,
          sessionStore: harness.sessionStore,
          bindDevice: harness.runtime.bindDevice,
          bindExactDevice: harness.runtime.bindExactDevice,
          admissionLedger: createScreenRecordingAdmissionLedger(),
          requestScope: {
            signal: caller.signal,
            checkDeadline: () => throwIfRequestExecutionDeadlineExceeded(requestId),
            diagnostics: { emit: () => {} },
            progress: { report: () => {} },
          },
          platformServices: daemonPlatformServicesFixture({ ensureLocalDeviceReady }),
          retainDeviceExecutionLock: async () => {},
          throwIfCanceled: () => {},
        }),
    ).then(
      (response) => ({ response }),
      (error: unknown) => ({ error }),
    );
    try {
      await Promise.race([
        started,
        result.then((value) => {
          expect.fail(`recovery ended before readiness: ${JSON.stringify(value)}`);
        }),
      ]);
      if (deliverTimer) {
        await vi.advanceTimersByTimeAsync(5_000);
      } else {
        vi.setSystemTime(Date.now() + 5_001);
        expect(readinessSignal?.aborted).toBe(false);
        releaseReadiness(true);
      }
      expect(await result).toMatchObject({ response: { ok: false } });
      expect(readinessAborted, 'the recovery cutoff must stop its in-flight readiness').toBe(true);
      expect(readinessSignal?.reason).toBeInstanceOf(Error);
      expect(readinessSignal?.reason).toMatchObject({
        name: 'DurableCaptureRecoveryDeadlineError',
      });
      expect(readinessSignal?.reason.deadlineMs).toBe(5_000);
      expect(caller.signal.aborted).toBe(false);
      expect(harness.runtime.reattach).not.toHaveBeenCalled();
      expect(harness.runtime.finish).not.toHaveBeenCalled();
      ensureLocalDeviceReady.mockResolvedValue(true);
      await ensureDeviceReady(
        harness.session.device,
        daemonPlatformServicesFixture({ ensureLocalDeviceReady }),
        { signal: caller.signal, diagnostics: { emit: () => {} }, progress: { report: () => {} } },
      );
      expect(ensureLocalDeviceReady).toHaveBeenCalledTimes(2);
    } finally {
      releaseReadiness?.(true);
      await result;
      clearRequestAbortRegistration(registration);
      vi.useRealTimers();
    }
  },
);

const BOOT_ENDED_STOP = {
  ok: true,
  data: {
    recording: 'stopped',
    reason: 'boot-ended',
    recorder: 'confirmed',
    artifactStatus: 'unavailable',
    artifacts: [],
    warning:
      'The Android device rebooted and ended the recording. No video was exported. Start a new recording if you still need video.',
  },
};

async function startThenLoseLiveHandle(
  harness: ReturnType<typeof makeRecordRuntimeHarness>,
  prefix: string,
) {
  await harness.run(['start', path.join(mkdtempForTestSync(prefix), 'capture.mp4')]);
  const ref = harness.sessionStore.lookup(harness.sessionName);
  if (!ref) throw new Error('Expected adopted recording session');
  harness.sessionStore.update(ref, { screenRecording: undefined });
}

test('record stop succeeds without a video when a device reboot ended the recording', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-boot-ended-stop-', {
    runtime: { reattachEnded: true },
  });
  await startThenLoseLiveHandle(harness, 'record-runtime-boot-ended-output-');

  await expect(harness.run(['stop'])).resolves.toStrictEqual(BOOT_ENDED_STOP);
  expect(harness.runtime.finish).not.toHaveBeenCalled();
  expect(harness.runtime.forceCleanup).not.toHaveBeenCalled();
  expect(harness.runtime.cleanup).not.toHaveBeenCalled();
  expectDecodedCompletedRecording(harness.sessionStore, harness.sessionName);

  await expect(harness.run(['stop'])).resolves.toStrictEqual(BOOT_ENDED_STOP);
  expect(harness.runtime.reattach).toHaveBeenCalledOnce();
});

test.each([
  { settled: 'a reboot that recovery proved', reattachEnded: true, expected: BOOT_ENDED_STOP },
  {
    settled: 'a loss nobody proved',
    reattachEnded: false,
    expected: { ok: false, error: { code: 'INVALID_ARGS', message: 'no active recording' } },
  },
])('record stop after recovery settled $settled', async ({ reattachEnded, expected }) => {
  const harness = makeRecordRuntimeHarness('record-runtime-boot-ended-recovered-', {
    runtime: { reattachEnded },
  });
  await startThenLoseLiveHandle(harness, 'record-runtime-boot-ended-recovered-output-');
  const resourcePath = recordingResourcePath(harness.sessionStore, harness.sessionName);
  const scope = {
    signal: new AbortController().signal,
    diagnostics: { emit: () => {} },
    progress: { report: () => {} },
  };
  await expect(
    screenRecordingDurableResource.recoverOne(
      {
        sessionsDir: path.dirname(harness.sessionStore.resolveSessionDir(harness.sessionName)),
        scope,
        acquireControl: async (envelope, recoveryScope) =>
          createScreenRecordingRecoveryControl({
            runtime: await harness.runtime.bindExactDevice(
              harness.session.device,
              envelope.owner,
              envelope.fence,
              screenRecordingRecoveryUse,
              recoveryScope,
            ),
            dispose: async () => {},
          }),
      },
      resourcePath,
    ),
  ).resolves.toBe('recovered');
  harness.runtime.bindExactDeviceCalls.mockClear();

  await expect(harness.run(['stop'])).resolves.toMatchObject(expected);
  expect(harness.runtime.bindExactDeviceCalls).not.toHaveBeenCalled();
});

/**
 * A recording whose native resource is missing without a cause is cleared by the next start's
 * recovery, so the stop names a start that works without an app session.
 */
test('record stop on a missing recording names a start that clears it', async () => {
  const harness = makeRecordRuntimeHarness('record-runtime-missing-hint-');
  await startThenLoseLiveHandle(harness, 'record-runtime-missing-hint-output-');

  await expect(harness.run(['stop'])).resolves.toMatchObject({
    ok: false,
    error: {
      code: 'COMMAND_FAILED',
      details: { reason: 'resource-missing' },
      hint: expect.stringContaining('--scope device'),
    },
  });
});
