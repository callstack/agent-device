import fs from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import {
  readRemoteConnectionState,
  writeRemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import * as browserLaunch from '../cli/browser-launch.ts';
import {
  cloudAttachmentPath,
  readCloudConnection,
  removeCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { hostedProviderDaemonDir } from '../cli/connection/cloud-provider-attachment.ts';
import { materializeRemoteConnectionForCommand } from '../cli/commands/connection-runtime.ts';
import { createTestClient, grantedLease } from './remote-connection.fixtures.ts';
import { runCliCapture } from './cli-capture.ts';
import { hostedDevice, locationOf, stubCloudApi } from './cli-cloud-session.fixtures.ts';
import {
  args,
  limrunEnv,
  limrunLease,
  scopedToken,
  writeHostedDaemonRegistration,
} from './cli-cloud-limrun.fixtures.ts';

const { stop } = vi.hoisted(() => ({ stop: vi.fn(async () => undefined) }));

vi.mock('@agent-device/daemon-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/daemon-client')>()),
  stopRecordedDaemon: stop,
}));

vi.mock('@agent-device/plugins/store', async (importOriginal) => {
  const original = await importOriginal<typeof import('@agent-device/plugins/store')>();
  const { hostedLimrunStoreCandidates } = await import('./cli-cloud-limrun.fixtures.ts');
  return { ...original, storePluginCandidates: hostedLimrunStoreCandidates };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  stop.mockReset();
});

test('a conflicting active hosted lease keeps its authoritative id', async () => {
  const env = limrunEnv('current');
  const location = locationOf(env);
  const broker = stubCloudApi();
  broker.mockResolvedValueOnce(Response.json(limrunLease('ios'), { status: 201 }));
  expect((await runCliCapture(args('ios'), { env })).code).toBeNull();
  const connected = readRemoteConnectionState(location)!;
  writeRemoteConnectionState({
    stateDir: location.stateDir,
    state: { ...connected, leaseId: undefined },
  });
  const allocations: (string | undefined)[] = [];
  const response = await runCliCapture(['devices', '--json'], {
    env,
    sendToDaemon: async (request) => {
      if (request.command !== 'lease_allocate') throw new Error('Expected lease allocation');
      allocations.push(request.meta?.leaseId);
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGS',
          message: 'Lease id already in use',
          details: { reason: 'LEASE_ID_IN_USE', settled: false },
        },
      };
    },
  });
  expect(response.code).toBe(1);
  expect(JSON.parse(response.stdout).error.details.reason).toBe('LEASE_ID_IN_USE');
  expect(allocations).toEqual([readCloudConnection(location)?.hostedLeaseId]);
  expect(allocations[0]).toEqual(expect.any(String));
});

test('a DELETE 404 preserves the Limrun attachment until a confirmed broker release', async () => {
  const env = limrunEnv('current');
  const location = locationOf(env);
  const broker = stubCloudApi();
  broker.mockResolvedValueOnce(Response.json(limrunLease('ios'), { status: 201 }));
  expect((await runCliCapture(args('ios'), { env })).code).toBeNull();
  writeHostedDaemonRegistration(location);
  const attachment = cloudAttachmentPath(location);
  const readSnapshot = () =>
    runCliCapture(['snapshot', '--json'], {
      env,
      sendToDaemon: async ({ command, meta }) =>
        command === 'lease_allocate' || command === 'lease_heartbeat'
          ? {
              ok: true,
              data: {
                lease: {
                  leaseId: meta?.leaseId,
                  tenantId: meta?.tenantId,
                  runId: meta?.runId,
                  clientId: meta?.clientId,
                  backend: 'ios-instance',
                  leaseProvider: 'limrun',
                },
              },
            }
          : { ok: true, data: {} },
    });
  const before = await readSnapshot();
  expect(before.code, before.stdout).toBeNull();
  const activeLease = before.calls.find(({ command }) => command === 'snapshot')?.meta?.leaseId;
  expect(activeLease).toEqual(expect.any(String));
  const record = readCloudConnection(location)!;

  broker.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const refused = await runCliCapture(['disconnect', '--json'], { env });
  expect(JSON.parse(refused.stdout).error.details.reason).toBe('cloud_session_not_found');
  expect(stop).not.toHaveBeenCalled();
  expect(fs.existsSync(attachment)).toBe(true);
  expect(readCloudConnection(location)).toEqual(record);

  const snapshot = await readSnapshot();
  expect(snapshot.code, snapshot.stdout).toBeNull();
  expect(snapshot.calls.find(({ command }) => command === 'snapshot')?.meta?.leaseId).toBe(
    activeLease,
  );

  broker.mockImplementationOnce(async () => {
    expect(stop).not.toHaveBeenCalled();
    expect(fs.existsSync(attachment)).toBe(true);
    return new Response(null, { status: 204 });
  });
  const disconnected = await runCliCapture(['disconnect', '--json'], { env });
  expect(disconnected.code, disconnected.stdout).toBeNull();
  expect(stop).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({
      paths: expect.objectContaining({ baseDir: hostedProviderDaemonDir(location, record) }),
    }),
  );
  expect(fs.existsSync(attachment)).toBe(false);
  expect(readCloudConnection(location)).toBeNull();
  expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'DELETE', 'DELETE']);
});

test('a stale materialization cannot overwrite the replacement cloud session', async () => {
  const env = limrunEnv('current');
  const location = locationOf(env);
  const fetchMock = stubCloudApi();
  fetchMock.mockResolvedValueOnce(Response.json(limrunLease('android'), { status: 201 }));
  expect(
    (await runCliCapture(['connect', 'cloud', '--platform', 'android', '--json'], { env })).code,
  ).toBeNull();
  const state = readRemoteConnectionState(location)!;
  let signalAllocating!: () => void;
  const allocating = new Promise<void>((resolve) => {
    signalAllocating = resolve;
  });
  let resumeAllocation!: () => void;
  const resume = new Promise<void>((resolve) => {
    resumeAllocation = resolve;
  });
  const materialized = materializeRemoteConnectionForCommand({
    host: createTestHostEnvironment(),
    command: 'open',
    flags: {
      help: false,
      json: true,
      version: false,
      session: location.session,
      stateDir: location.stateDir,
      remoteConfig: state.remoteConfigPath,
    },
    cloudGeneration: state.cloudSession?.generation,
    selection: {
      stateDir: location.stateDir,
      state: { ...state, leaseId: undefined },
      existing: true,
    },
    client: createTestClient({
      allocate: async (request) => {
        signalAllocating();
        await resume;
        return grantedLease(request);
      },
    }),
  });
  const stale = expect(materialized).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'cloud_connection_changed' },
  });
  await Promise.race([allocating, materialized]);
  expect((await runCliCapture(['disconnect', '--json'], { env })).code).toBeNull();
  fetchMock.mockResolvedValueOnce(
    Response.json({ ...hostedDevice, id: '00000000-0000-4000-8000-000000000002' }, { status: 201 }),
  );
  expect((await runCliCapture(args('ios'), { env })).code).toBeNull();
  resumeAllocation();
  await stale;
  expect(readRemoteConnectionState(location)?.cloudSession?.id).toBe(
    '00000000-0000-4000-8000-000000000002',
  );
});

test.each(['saved record', 'state only'] as const)(
  'a failed local retirement preserves release confirmation with $0',
  async (source) => {
    const env = limrunEnv('current');
    const location = locationOf(env);
    const broker = stubCloudApi();
    broker.mockResolvedValueOnce(Response.json(limrunLease('ios'), { status: 201 }));
    expect((await runCliCapture(args('ios'), { env })).code).toBeNull();
    writeHostedDaemonRegistration(location);
    const methods = ['POST', 'DELETE'];
    if (source === 'state only') {
      removeCloudConnection(location);
      broker.mockResolvedValueOnce(Response.json({ id: hostedDevice.id, state: 'running' }));
      methods.splice(1, 0, 'GET');
    }
    stop.mockRejectedValueOnce(new Error('private retirement failure'));
    const disconnect = await runCliCapture(['disconnect', '--json'], { env });
    expect(JSON.parse(disconnect.stdout).error.details.reason).toBe(
      'cloud_attachment_daemon_stop_unconfirmed',
    );
    expect(disconnect.stdout + disconnect.stderr).not.toContain('private retirement failure');
    expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(methods);
    expect(readCloudConnection(location)).toMatchObject({
      phase: 'closing',
      id: hostedDevice.id,
      brokerReleased: true,
    });
    expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
    const refused = await runCliCapture(['snapshot', '--json'], { env });
    expect(JSON.parse(refused.stdout).error.details.reason).toBe('cloud_connection_changed');
    expect(refused.calls).toEqual([]);
    const retryOptions = { env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined } };
    stop.mockRejectedValueOnce(new Error('private retirement failure'));
    const stillClosing = await runCliCapture(['disconnect', '--json'], retryOptions);
    expect(JSON.parse(stillClosing.stdout).error.details.reason).toBe(
      'cloud_attachment_daemon_stop_unconfirmed',
    );
    expect(readCloudConnection(location)).toMatchObject({ phase: 'closing', brokerReleased: true });
    expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(methods);
    const recovered = await runCliCapture(['disconnect', '--json'], retryOptions);
    expect(JSON.parse(recovered.stdout).data.released).toBe(true);
    expect(broker.mock.calls.map(([, init]) => init.method)).toEqual(methods);
    expect(stop).toHaveBeenCalledTimes(3);
    expect(readCloudConnection(location)).toBeNull();
  },
);

test('a signed viewer link carrying the attachment credential stays out of the approved lease', async () => {
  const env = limrunEnv('current');
  const scopedFragment = Array.from(
    scopedToken,
    (char) => '%' + char.charCodeAt(0).toString(16),
  ).join('');
  const viewerUrl = `https://viewer.example/watch?view=live#token=${scopedFragment}`;
  const fetchMock = stubCloudApi();
  fetchMock.mockResolvedValueOnce(
    Response.json({ ...limrunLease('ios'), viewerUrl }, { status: 201 }),
  );
  const open = vi.spyOn(browserLaunch, 'openUrlInBrowser').mockResolvedValue(true);

  const result = await runCliCapture([...args('ios'), '--show-viewer'], { env });
  expect(result.code, result.stderr || result.stdout).toBeNull();
  expect(JSON.parse(result.stdout).data).toMatchObject({
    viewerAvailable: false,
    cloudSessionId: hostedDevice.id,
  });
  expect(open).not.toHaveBeenCalled();
  expect(result.stdout + result.stderr).not.toContain(viewerUrl);
  expect(result.stdout + result.stderr).not.toContain(scopedToken);
  const record = readRemoteConnectionState(locationOf(env))!;
  expect(JSON.stringify(record)).not.toContain(viewerUrl);
  expect(fs.readFileSync(record.remoteConfigPath, 'utf8')).not.toContain(viewerUrl);
  expect(fs.readFileSync(cloudAttachmentPath(locationOf(env)), 'utf8')).not.toContain(viewerUrl);
  expect((await runCliCapture(['disconnect', '--json'], { env })).code).toBeNull();
});
