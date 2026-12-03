import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  IOS_SIMULATOR,
  closeLoopbackServer,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { createDurableResourceEnvelope } from '@agent-device/capture-kit';
import { screenRecordingResourceStore } from '@agent-device/capture-kit/screen-recording-resource-store';
import { resolveScreenRecordingStopRecovery } from '@agent-device/capture-kit/screen-recording-stop-recovery';
import { DAEMON_HTTP_LEASE_HEADER } from '@agent-device/contracts/daemon-http';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import type {
  ScreenRecordingCompletion,
  ScreenRecordingLiveHandle,
} from '@agent-device/contracts/screen-recording-runtime';
import { deriveRecordingTelemetryPath } from '@agent-device/capture-kit/recording-telemetry';
import { makeIosSession } from '../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import { platformResourceCleanupFixture } from '../../__tests__/support/platform-resource-cleanup-fixture.ts';
import type { SessionStore } from '../../core/session-store.ts';
import type { SessionState } from '../../core/session-state.ts';
import {
  cleanupDownloadableArtifact,
  leaseVerifier,
  listDownloadableArtifacts,
} from '../../resources/artifact-tracking.ts';
import { tryHandleDownloadableArtifactHttpRoute } from '../../server/downloadable-artifact-http.ts';
import { collectSuiteRecordingOutputs, commitRecordingOutputs } from '../recording-outputs.ts';
import { teardownSessionResources } from '../session-teardown.ts';
import { makeRecordRuntimeHarness } from '../handlers/__tests__/record-runtime.fixtures.ts';
import { finishLiveScreenRecording } from '@agent-device/capture-kit/screen-recording-session-resource';
import { bindSessionScreenRecording } from '../../core/session-capture-binding.ts';

const TENANT = 'tenant-a';
const LEASE_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const OWNER = { tenantId: TENANT, leaseId: LEASE_ID };
const ADDRESS = `${TENANT}:checkout-flow`;
const createdPaths: string[] = [];

afterEach(async () => {
  for (const { id } of await listDownloadableArtifacts(OWNER, process.env)) {
    cleanupDownloadableArtifact(id);
  }
  for (const filePath of createdPaths.splice(0)) fs.rmSync(filePath, { force: true });
  vi.useRealTimers();
});

type RecordingExport = {
  outPath: string;
  clientOutPath?: string;
  telemetryPath: string;
  daemonOwned?: true;
};

function remoteRecordingExport(): RecordingExport {
  const outPath = path.join(mkdtempForTestSync('daemon-recording-export-'), 'checkout.mp4');
  return {
    outPath,
    clientOutPath: '/Users/client/checkout.mp4',
    daemonOwned: true,
    telemetryPath: deriveRecordingTelemetryPath(outPath),
  };
}

function localRecordingExport(): RecordingExport {
  const outPath = path.join(mkdtempForTestSync('agent-device-local-recording-'), 'checkout.mp4');
  return { outPath, telemetryPath: deriveRecordingTelemetryPath(outPath) };
}

/** Publishes a session whose live recording finishes into `recordingExport`, or fails to stop. */
function publishRecordingSession(
  sessionStore: SessionStore,
  recordingExport: RecordingExport,
  options: {
    leased?: boolean;
    finishFails?: boolean;
    unleasedProducer?: boolean;
    producerTenant?: string;
    omitTelemetry?: boolean;
    legacy?: boolean;
  } = {},
) {
  const session: SessionState = makeIosSession(ADDRESS, {
    appBundleId: 'com.example.app',
    ...(options.leased === false
      ? {}
      : {
          lease: { leaseId: LEASE_ID, tenantId: TENANT, runId: 'run-1', backend: 'ios-simulator' },
        }),
  });
  const completion: ScreenRecordingCompletion = {
    backend: 'simctl recordVideo',
    outPath: recordingExport.outPath,
    ...(recordingExport.clientOutPath ? { clientOutPath: recordingExport.clientOutPath } : {}),
    telemetryPath: recordingExport.telemetryPath,
    startedAt: Date.now() - 5_000,
    completedAt: Date.now(),
    scope: 'app',
    showTouches: true,
    recordOnlySession: false,
  };
  const finish = vi.fn(async () => {
    if (options.finishFails) {
      return {
        status: 'cleanup-pending',
        reason: 'transport-failed',
        message: 'failed to stop recording',
      } as const;
    }
    createdPaths.push(recordingExport.outPath, recordingExport.telemetryPath);
    fs.writeFileSync(recordingExport.outPath, 'video');
    if (!options.omitTelemetry) fs.writeFileSync(recordingExport.telemetryPath, '{"events":[]}');
    return { status: 'completed', result: completion } as const;
  });
  const forceCleanup = vi.fn(async () => ({ status: 'cleaned' }) as const);
  const handle: ScreenRecordingLiveHandle = {
    inspect: () => ({ ...completion, gestureEvents: [] }),
    appendGestureEvents: () => {},
    setTouchReferenceFrame: () => {},
    setRunnerSessionId: () => {},
    invalidate: () => {},
    finish,
    forceCleanup,
    [Symbol.asyncDispose]: async () => {},
  };
  const lifetimeId = randomUUID();
  const envelope = createDurableResourceEnvelope({
    resourceKind: 'screen-recording',
    sessionId: ADDRESS,
    device: { id: session.device.id, family: 'apple', appleOs: 'ios', kind: 'simulator' },
    owner: localRuntimeOwner('apple'),
    fence: { token: path.basename(path.dirname(recordingExport.outPath)), generation: 1 },
    lifecycle: 'open',
    descriptor: { version: 1, body: { recordingId: 'checkout-flow' } },
    metadata: {
      phase: 'active',
      ...(recordingExport.daemonOwned
        ? {
            remoteCaptureOutput: true,
            ...(!options.legacy
              ? {
                  remoteCapturePath: recordingExport.outPath,
                  remoteCaptureLifetime: lifetimeId,
                  remoteCaptureReservation: path.basename(path.dirname(recordingExport.outPath)),
                }
              : {}),
          }
        : {}),
      ...(options.unleasedProducer && !options.producerTenant
        ? {}
        : {
            remoteCaptureTenantId:
              options.leased === false ? null : (options.producerTenant ?? TENANT),
          }),
      remoteCaptureLease:
        options.leased === false || options.unleasedProducer ? 'unleased' : leaseVerifier(LEASE_ID),
    },
  });
  session.screenRecording = { handle, envelope };
  screenRecordingResourceStore.write(
    screenRecordingResourceStore.resolvePath(sessionStore.resolveSessionDir(ADDRESS)),
    envelope,
  );
  return { ref: sessionStore.publish(ADDRESS, session, lifetimeId), finish, forceCleanup };
}

async function teardown(sessionStore: SessionStore) {
  await teardownSessionResources({
    appLog: 'already-settled',
    ref: sessionStore.lookup(ADDRESS)!,
    sessionStore,
    platformCleanup: platformResourceCleanupFixture(),
  });
}

test('a leased session teardown keeps the remote recording export downloadable by its lease', async () => {
  const sessionStore = makeSessionStore('agent-device-leased-recording-');
  const recordingExport = remoteRecordingExport();
  publishRecordingSession(sessionStore, recordingExport);

  await teardown(sessionStore);

  const artifacts = await listDownloadableArtifacts(OWNER, process.env);
  expect(artifacts).toEqual([
    expect.objectContaining({
      artifactType: 'screen-recording',
      filename: 'checkout.mp4',
      sessionName: 'checkout-flow',
    }),
    expect.objectContaining({
      artifactType: 'screen-recording-telemetry',
      filename: path.basename(recordingExport.telemetryPath),
      sessionName: 'checkout-flow',
    }),
  ]);
  expect(await listDownloadableArtifacts({ tenantId: 'tenant-b' }, process.env)).toEqual([]);
  expect(await listDownloadableArtifacts({ tenantId: TENANT }, process.env)).toEqual([]);
  expect(
    await listDownloadableArtifacts({ tenantId: TENANT, leaseId: 'f'.repeat(32) }, process.env),
  ).toEqual([]);
});

test('a retained recording is deleted once its lease holder downloads it', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const sessionStore = makeSessionStore('agent-device-leased-recording-download-');
  const recordingExport = remoteRecordingExport();
  publishRecordingSession(sessionStore, recordingExport);
  await teardown(sessionStore);
  const [video] = await listDownloadableArtifacts(OWNER, process.env);
  const server = http.createServer((req, res) => {
    tryHandleDownloadableArtifactHttpRoute({
      req,
      res,
      authorize: async () => ({ tenantId: TENANT }),
      hostEnv: process.env,
    });
  });
  const port = await listenOnLoopback(server);
  try {
    const url = `http://127.0.0.1:${port}/artifacts/${video!.id}`;
    const refused = await fetch(url);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({
      code: 'UNAUTHORIZED',
      reason: 'LEASE_OUTPUT_MISMATCH',
      field: 'leaseId',
    });

    const response = await fetch(url, { headers: { [DAEMON_HTTP_LEASE_HEADER]: LEASE_ID } });

    expect(await response.text()).toBe('video');
    await vi.waitFor(() => expect(fs.existsSync(recordingExport.outPath)).toBe(false));
    expect(
      (await listDownloadableArtifacts(OWNER, process.env)).map((a) => a.artifactType),
    ).toEqual(['screen-recording-telemetry']);
  } finally {
    await closeLoopbackServer(server);
  }
});

test('a retained recording nobody downloads is deleted when it expires', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const sessionStore = makeSessionStore('agent-device-leased-recording-expiry-');
  const recordingExport = remoteRecordingExport();
  publishRecordingSession(sessionStore, recordingExport);
  await teardown(sessionStore);
  expect(await listDownloadableArtifacts(OWNER, process.env)).toHaveLength(2);

  await vi.advanceTimersByTimeAsync(15 * 60 * 1000);

  expect(await listDownloadableArtifacts(OWNER, process.env)).toEqual([]);
  expect(fs.existsSync(recordingExport.outPath)).toBe(false);
  expect(fs.existsSync(recordingExport.telemetryPath)).toBe(false);
});

test('a failed teardown finish runs forced cleanup and keeps nothing for download', async () => {
  const sessionStore = makeSessionStore('agent-device-leased-recording-failed-');
  const { forceCleanup } = publishRecordingSession(sessionStore, remoteRecordingExport(), {
    finishFails: true,
  });

  await expect(teardown(sessionStore)).rejects.toThrow(/recording: .*failed to stop recording/);

  expect(forceCleanup).toHaveBeenCalledOnce();
  expect(await listDownloadableArtifacts(OWNER, process.env)).toEqual([]);
});

test('teardown with a missing sidecar keeps its source and publishes no partial recording', async () => {
  const sessionStore = makeSessionStore('agent-device-leased-recording-unregistered-');
  const recordingExport = remoteRecordingExport();
  publishRecordingSession(sessionStore, recordingExport, { omitTelemetry: true });

  await teardown(sessionStore);

  expect(await listDownloadableArtifacts(OWNER, process.env)).toEqual([]);
  expect(fs.readFileSync(recordingExport.outPath, 'utf8')).toBe('video');
  expect(fs.existsSync(recordingExport.telemetryPath)).toBe(false);
});

test('a record stop replay after a leased teardown serves the artifacts teardown kept', async () => {
  const sessionStore = makeSessionStore('agent-device-leased-recording-replay-');
  publishRecordingSession(sessionStore, remoteRecordingExport());
  await teardown(sessionStore);
  const retained = await listDownloadableArtifacts(OWNER, process.env);

  const recovery = resolveScreenRecordingStopRecovery({
    sessionName: ADDRESS,
    sessionStore,
    device: IOS_SIMULATOR,
  });
  if (recovery.kind !== 'completed') throw new Error(`expected a replay, got ${recovery.kind}`);
  const record = screenRecordingResourceStore.read(
    screenRecordingResourceStore.resolvePath(sessionStore.resolveSessionDir(ADDRESS)),
  );
  if (record.status !== 'decoded') throw new Error('Expected completed recording manifest');
  const artifacts = commitRecordingOutputs(record.envelope, false);

  expect(artifacts.map((artifact) => artifact.artifactId)).toEqual(retained.map((a) => a.id));
  expect(await listDownloadableArtifacts(OWNER, process.env)).toEqual([
    expect.objectContaining({ id: retained[0]!.id, sessionName: 'checkout-flow' }),
    expect.objectContaining({ id: retained[1]!.id, sessionName: 'checkout-flow' }),
  ]);
  expect(await listDownloadableArtifacts({ tenantId: TENANT }, process.env)).toEqual([]);
  cleanupDownloadableArtifact(retained[0]!.id);
  expect(() => commitRecordingOutputs(record.envelope, false)).toThrow(
    expect.objectContaining({ details: expect.objectContaining({ reason: 'RESOURCE_EXPIRED' }) }),
  );
});

test.each([undefined, '/client/local-copy.mp4'])(
  'a leased teardown leaves a local caller export at its path and registers nothing with client destination %s',
  async (clientOutPath) => {
    const sessionStore = makeSessionStore('agent-device-leased-recording-local-');
    const recordingExport = { ...localRecordingExport(), clientOutPath };
    publishRecordingSession(sessionStore, recordingExport);

    await teardown(sessionStore);

    expect(await listDownloadableArtifacts(OWNER, process.env)).toEqual([]);
    expect(fs.readFileSync(recordingExport.outPath, 'utf8')).toBe('video');
  },
);

test('an unleased session teardown registers nothing for a remote export', async () => {
  const sessionStore = makeSessionStore('agent-device-unleased-recording-');
  const recordingExport = remoteRecordingExport();
  publishRecordingSession(sessionStore, recordingExport, { leased: false });

  await teardown(sessionStore);

  expect(await listDownloadableArtifacts(OWNER, process.env)).toEqual([]);
  expect(await listDownloadableArtifacts({}, process.env)).toEqual([]);
  expect(fs.existsSync(recordingExport.outPath)).toBe(true);
});

test.each([undefined, '/client/downloads/checkout.mp4'])(
  'remote admission retains session-owned recordings after leased teardown with client destination %s',
  async (clientOutPath) => {
    const harness = makeRecordRuntimeHarness('leased-remote-session-recording-', {
      sessionName: ADDRESS,
      lease: {
        backend: 'ios-simulator',
        leaseId: LEASE_ID,
        tenantId: TENANT,
        runId: 'run-1',
      },
    });
    const start = harness.runtime.start.getMockImplementation()!;
    harness.runtime.start.mockImplementation(async (input) => {
      fs.writeFileSync(input.outputPath, 'session-owned-video');
      return await start(input);
    });
    const started = await harness.run(
      ['start'],
      clientOutPath ? { clientArtifactPaths: { outPath: clientOutPath } } : undefined,
      undefined,
      {
        publicNetworkOnly: true,
        admittedLease: {
          leaseId: LEASE_ID,
          tenantId: TENANT,
          runId: 'run-1',
          backend: 'android-instance',
          createdAt: 0,
          heartbeatAt: 0,
          expiresAt: 0,
        },
      },
    );
    expect(started.ok).toBe(true);
    const output = harness.runtime.start.mock.calls[0]![0].outputPath;
    expect(path.dirname(output)).toBe(harness.sessionStore.resolveSessionDir(ADDRESS));

    await teardown(harness.sessionStore);

    const artifacts = await listDownloadableArtifacts(OWNER, process.env);
    expect(artifacts).toEqual([
      expect.objectContaining({
        artifactType: 'screen-recording',
        filename: path.basename(clientOutPath ?? output),
        sessionName: 'checkout-flow',
      }),
    ]);
    expect(await listDownloadableArtifacts({ tenantId: 'tenant-b' }, process.env)).toEqual([]);
    expect(fs.readFileSync(output, 'utf8')).toBe('session-owned-video');
    expect(
      screenRecordingResourceStore.read(
        screenRecordingResourceStore.resolvePath(harness.sessionStore.resolveSessionDir(ADDRESS)),
      ),
    ).toMatchObject({
      status: 'decoded',
      envelope: { lifecycle: 'completed', metadata: { remoteCaptureOutput: true } },
    });
    cleanupDownloadableArtifact(artifacts[0]!.id);
    expect(fs.existsSync(output)).toBe(false);
  },
);

test.each([
  [undefined, true],
  ['former-tenant', true],
  [TENANT, false],
] as const)(
  'teardown preserves proof-less files for legacy producer %s (unleased: %s)',
  async (producerTenant, unleasedProducer) => {
    const sessionStore = makeSessionStore('agent-device-unleased-recording-');
    const output = remoteRecordingExport();
    publishRecordingSession(sessionStore, output, {
      legacy: true,
      unleasedProducer,
      producerTenant,
    });

    await teardown(sessionStore);

    expect(await listDownloadableArtifacts({ tenantId: TENANT }, {})).toEqual([]);
    expect(await listDownloadableArtifacts({ tenantId: producerTenant }, {})).toEqual([]);
    expect(await listDownloadableArtifacts(OWNER, {})).toEqual([]);
    expect(fs.readFileSync(output.outPath, 'utf8')).toBe('video');
  },
);

const REMOTE_LEASED_REQUEST = {
  publicNetworkOnly: true,
  admittedLease: {
    leaseId: LEASE_ID,
    tenantId: TENANT,
    runId: 'run-1',
    backend: 'ios-simulator',
    createdAt: 0,
    heartbeatAt: 0,
    expiresAt: 0,
  },
} as const;

/** A remote leased recording whose completion another call committed while the live handle stays bound. */
async function commitWithoutPublishing(prefix: string) {
  const harness = makeRecordRuntimeHarness(prefix, {
    sessionName: ADDRESS,
    lease: { backend: 'ios-simulator', leaseId: LEASE_ID, tenantId: TENANT, runId: 'run-1' },
  });
  const start = harness.runtime.start.getMockImplementation()!;
  harness.runtime.start.mockImplementation(async (input) => {
    fs.writeFileSync(input.outputPath, 'video');
    return await start(input);
  });
  expect(await harness.run(['start'], undefined, undefined, REMOTE_LEASED_REQUEST)).toMatchObject({
    ok: true,
  });
  const ref = harness.sessionStore.lookup(ADDRESS)!;
  const live = ref.session.screenRecording!;
  await finishLiveScreenRecording({
    binding: bindSessionScreenRecording(harness.sessionStore, ref),
    intent: 'capture',
  });
  harness.sessionStore.update(ref, { screenRecording: live });
  return harness;
}

test('a live stop that replays a committed recording does not publish it', async () => {
  const harness = await commitWithoutPublishing('agent-device-recording-replayed-stop-');

  const replayed = await harness.run(['stop'], undefined, undefined, REMOTE_LEASED_REQUEST);

  expect(replayed).toMatchObject({
    ok: false,
    error: { details: { reason: 'RESOURCE_EXPIRED' } },
  });
  expect(await listDownloadableArtifacts(OWNER, process.env)).toEqual([]);
});

test('a committed recording is not published once its download window has passed', async () => {
  const harness = await commitWithoutPublishing('agent-device-recording-expired-');
  const record = screenRecordingResourceStore.read(
    screenRecordingResourceStore.resolvePath(harness.sessionStore.resolveSessionDir(ADDRESS)),
  );
  if (record.status !== 'decoded') throw new Error('Expected completed recording manifest');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 15 * 60 * 1000);

  expect(() => commitRecordingOutputs(record.envelope, true)).toThrow(
    expect.objectContaining({ details: expect.objectContaining({ reason: 'RESOURCE_EXPIRED' }) }),
  );
  expect(await listDownloadableArtifacts(OWNER, process.env)).toEqual([]);
});

test('a teardown that replays a committed recording does not publish it', async () => {
  const harness = await commitWithoutPublishing('agent-device-recording-replayed-teardown-');

  await teardown(harness.sessionStore);

  expect(await listDownloadableArtifacts(OWNER, process.env)).toEqual([]);
});

test.each([
  { name: 'committed', replayed: false, published: 1 },
  { name: 'replayed', replayed: true, published: 0 },
])('suite cleanup publishes a recording only when its stop $name it', async (c) => {
  const harness = makeRecordRuntimeHarness('agent-device-suite-recording-', {
    sessionName: ADDRESS,
    lease: { backend: 'ios-simulator', leaseId: LEASE_ID, tenantId: TENANT, runId: 'run-1' },
  });
  const start = harness.runtime.start.getMockImplementation()!;
  harness.runtime.start.mockImplementation(async (input) => {
    fs.writeFileSync(input.outputPath, 'video');
    return await start(input);
  });
  const archivePath = path.join(mkdtempForTestSync('suite-recording-archive-'), 'recording.mp4');
  const committedRecordings = new Set<string>();
  const suite = { onCommitted: (fence: string) => void committedRecordings.add(fence) };
  const run = (positionals: string[]) =>
    harness.run(positionals, undefined, undefined, REMOTE_LEASED_REQUEST, undefined, suite);
  expect(await run(['start', archivePath])).toMatchObject({ ok: true });
  const ref = harness.sessionStore.lookup(ADDRESS)!;
  if (c.replayed) {
    const live = ref.session.screenRecording!;
    await finishLiveScreenRecording({
      binding: bindSessionScreenRecording(harness.sessionStore, ref),
      intent: 'capture',
    });
    harness.sessionStore.update(ref, { screenRecording: live });
  }

  await run(['stop']);
  const outputs = await collectSuiteRecordingOutputs(
    harness.sessionStore,
    ref,
    committedRecordings,
  );

  expect(outputs).toHaveLength(c.published);
  expect(fs.existsSync(archivePath)).toBe(c.published === 1);
});
