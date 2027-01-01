import fs from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { startDaemonRuntime } from '@agent-device/daemon';
import { readRegisteredDaemon, sendDaemonRequest } from '@agent-device/daemon-client';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import type { DaemonWireRequest } from '@agent-device/contracts/command';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import {
  readRemoteConnectionState,
  writeRemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { bindCloudAttachment, bindHostedDaemon } from '../cli/connection/cloud-attachment.ts';
import {
  cloudAttachmentPath,
  readCloudConnection,
  writeCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { hostedPluginDaemonDir } from '../cli/connection/cloud-plugin-attachment.ts';
import { runCliCapture } from './cli-capture.ts';
import { hostedDevice, locationOf, stubCloudApi } from './cli-cloud-session.fixtures.ts';
import { createDaemonRuntimeDeps } from '../daemon-composition.ts';
import {
  adb,
  args,
  instance,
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

test('hosted daemon ownership precedes credential read and bounds allocation over HTTP and socket', async () => {
  const env = limrunEnv('current');
  const location = locationOf(env);
  const mock = stubCloudApi();
  mock.mockResolvedValueOnce(Response.json(limrunLease('ios'), { status: 201 }));
  expect((await runCliCapture(args('ios'), { env })).code).toBeNull();
  vi.unstubAllGlobals();
  const state = readRemoteConnectionState(location)!;
  const attached = await bindCloudAttachment({
    location,
    session: state.cloudSession!,
    host: createTestHostEnvironment({ env }),
    flags: { help: false, json: true, version: false },
  });
  const paths = resolveDaemonPaths(attached.daemonStateDir);
  const host = createTestHostEnvironment({
    env: {
      ...attached.host.env,
      AGENT_DEVICE_STATE_DIR: paths.baseDir,
      AGENT_DEVICE_DAEMON_SERVER_MODE: 'dual',
    },
  });
  const captureAllocate = vi.fn(async () => undefined);
  const bindAttachment = vi.fn(async (stateDir: string) => {
    expect(fs.existsSync(paths.lockPath)).toBe(true);
    expect(fs.existsSync(paths.infoPath)).toBe(false);
    expect(host.env.LIM_IOS_INSTANCE_TOKEN).toBeUndefined();
    return bindHostedDaemon(host, stateDir);
  });
  const runtime = await startDaemonRuntime({
    host,
    bindAttachment,
    ownership: 'embedded',
    composeDeps: async (params) => {
      const deps = await createDaemonRuntimeDeps(params);
      return {
        ...deps,
        providerRuntimeIds: ['limrun'],
        leaseLifecycleProvider: {
          allocate: captureAllocate,
          release: async () => ({ release: 'confirmed' }),
        },
      };
    },
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  try {
    expect(JSON.parse(fs.readFileSync(paths.infoPath, 'utf8')).hostedAttachment).toEqual({
      session: location.session,
      generation: state.cloudSession?.generation,
    });
    const info = await readRegisteredDaemon(paths, { required: true });
    const admin = await fetch(`http://127.0.0.1:${info.httpPort}/admin/leases`, {
      headers: { authorization: `Bearer ${runtime.token}` },
    });
    expect(admin.status).toBe(404);
    await admin.body?.cancel();
    const request: DaemonWireRequest = {
      session: location.session,
      token: runtime.token,
      command: 'lease_allocate',
      positionals: [],
      meta: {
        sessionExplicit: true,
        tenantId: state.tenant,
        runId: state.runId,
        leaseProvider: 'limrun',
        leaseBackend: state.leaseBackend,
        clientId: state.clientId,
        leaseId: attached.hostedLease?.id ?? '0'.repeat(32),
      },
    };
    const scopeError = { details: { reason: 'LEASE_SESSION_MISMATCH' } };
    for (const transport of ['http', 'socket'] as const) {
      const send = (req: DaemonWireRequest) =>
        sendDaemonRequest(info, req, transport, paths, 3_000, {
          host: createTestHostEnvironment(),
        });
      for (const refused of [
        { ...request, session: 'unrelated-session' },
        { ...request, meta: { ...request.meta, tenantId: 'unrelated-tenant' } },
        { ...request, meta: { ...request.meta, runId: 'unrelated-run' } },
        { ...request, meta: { ...request.meta, leaseId: undefined } },
        { ...request, command: 'snapshot', meta: { ...request.meta, leaseId: 'unrelated-lease' } },
        { ...request, command: 'artifacts', meta: { ...request.meta, leaseId: null as never } },
      ]) {
        const result = await send(refused).catch((error: unknown) => ({ ok: false, error }));
        expect(result).toMatchObject({ ok: false, error: scopeError });
      }
      expect(captureAllocate).toHaveBeenCalledTimes(transport === 'http' ? 0 : 1);
      expect(
        await send({
          ...request,
          meta: { ...request.meta, runId: ` ${state.runId} `, clientId: ` ${state.clientId} ` },
        }),
      ).toMatchObject({
        ok: true,
        data: { lease: { leaseId: attached.hostedLease?.id } },
      });
    }
    const auxiliary = (route: string, headers: Record<string, string> = {}, init?: RequestInit) =>
      fetch(`http://127.0.0.1:${info.httpPort}${route}`, {
        ...init,
        headers: { authorization: `Bearer ${runtime.token}`, ...headers },
      });
    const leaseHeaders = { 'x-agent-device-lease-id': request.meta!.leaseId! };
    for (const route of ['/artifacts', '/sessions/unrelated/requests/fixture/diagnostics']) {
      const refused = await auxiliary(route);
      expect(refused.status).toBe(401);
      expect(await refused.json()).toMatchObject({ reason: 'LEASE_SESSION_MISMATCH' });
    }
    const wrongSession = await auxiliary(
      '/sessions/unrelated/requests/fixture/diagnostics',
      leaseHeaders,
    );
    expect(wrongSession.status).toBe(401);
    await wrongSession.body?.cancel();
    const wrongTenant = await auxiliary('/artifacts', {
      ...leaseHeaders,
      'x-agent-device-tenant': 'unrelated-tenant',
    });
    expect(wrongTenant.status).toBe(401);
    await wrongTenant.body?.cancel();
    const upload = await auxiliary('/upload', {}, { method: 'POST', body: 'fixture' });
    expect(upload.status).toBe(401);
    await upload.body?.cancel();
    const inventory = await auxiliary('/artifacts', leaseHeaders);
    expect(inventory.status).toBe(200);
    expect(await inventory.json()).toMatchObject({ artifacts: [] });
    expect(bindAttachment).toHaveBeenCalledOnce();
    const listDevices = () =>
      runCliCapture(['devices', '--json'], {
        env,
        sendToDaemon: async (req) =>
          ['lease_allocate', 'lease_heartbeat'].includes(req.command)
            ? await sendDaemonRequest(
                info,
                { ...req, token: runtime.token },
                'socket',
                paths,
                3_000,
                { host },
              )
            : { ok: true, data: { devices: [] } },
      });
    const devices = await listDevices();
    expect(devices.code, devices.stdout).toBeNull();
    const settledId = attached.hostedLease?.id;
    expect(readRemoteConnectionState(location)?.leaseId).toBe(settledId);
    const released = await sendDaemonRequest(
      info,
      { ...request, command: 'lease_release' },
      'socket',
      paths,
      3_000,
      { host },
    );
    expect(released).toMatchObject({ ok: true, data: { released: true } });
    // Simulate an exit after rotating the authoritative id but before saving the new lease.
    const interruptedReplacement = 'a'.repeat(32);
    writeCloudConnection(location, {
      ...readCloudConnection(location)!,
      hostedLeaseId: interruptedReplacement,
    });
    expect(readRemoteConnectionState(location)?.leaseId).toBe(settledId);
    const reopened = await listDevices();
    expect(reopened.code, reopened.stdout).toBeNull();
    const replacement = readRemoteConnectionState(location)?.leaseId;
    expect(replacement).toBe(interruptedReplacement);
    expect(replacement).not.toBe(settledId);
    expect(readCloudConnection(location)).toMatchObject({
      hostedLeaseId: replacement,
      generation: state.cloudSession?.generation,
    });
    expect(await sendDaemonRequest(info, request, 'socket', paths, 3_000, { host })).toMatchObject({
      ok: false,
      error: scopeError,
    });
    expect(
      await sendDaemonRequest(
        info,
        { ...request, command: 'lease_release', meta: { ...request.meta, leaseId: replacement } },
        'socket',
        paths,
        3_000,
        { host },
      ),
    ).toMatchObject({ ok: true, data: { released: true } });
    const rotated = await listDevices();
    expect(rotated.code, rotated.stdout).toBeNull();
    const finalLease = readRemoteConnectionState(location)?.leaseId;
    expect(finalLease).toEqual(expect.any(String));
    expect(finalLease).not.toBe(replacement);
    expect(readCloudConnection(location)?.hostedLeaseId).toBe(finalLease);
    const releaseMock = stubCloudApi();
    const localOnly = await runCliCapture(['disconnect', '--json'], {
      env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined },
    });
    expect(localOnly.code).toBe(1);
    expect(releaseMock).not.toHaveBeenCalled();
    expect(readCloudConnection(location)?.phase).toBe('committed');
    const verified = await runCliCapture(['disconnect', '--json'], { env });
    expect(JSON.parse(verified.stdout).error.details.reason).toBe(
      'cloud_attachment_daemon_stop_unconfirmed',
    );
    expect(readCloudConnection(location)).toMatchObject({ phase: 'closing', brokerReleased: true });
    expect(releaseMock.mock.calls.map(([, init]) => init.method)).toEqual(['DELETE']);
    vi.unstubAllGlobals();
    expect(await sendDaemonRequest(info, request, 'socket', paths, 3_000, { host })).toMatchObject({
      ok: false,
      error: { details: { reason: 'cloud_connection_changed' } },
    });
  } finally {
    await runtime.close();
  }
});

const ambientCredentialNames = (env: NodeJS.ProcessEnv) =>
  Object.keys(env).filter((name) => /^(LIMRUN_API_KEY|LIM_(IOS|ANDROID)_INSTANCE_)/.test(name));

test.each(['ios', 'android'] as const)(
  'binds only the scoped %s credential and tears down the generation before DELETE',
  async (platform) => {
    const env = limrunEnv('current');
    const location = locationOf(env);
    const mock = stubCloudApi();
    mock.mockResolvedValueOnce(Response.json(limrunLease(platform), { status: 201 }));
    const connected = await runCliCapture(args(platform), { env });
    expect(connected.code, connected.stderr || connected.stdout).toBeNull();
    expect(JSON.parse(String(mock.mock.calls[0]?.[1].body)).accepts).toEqual([
      'agent-device-daemon',
      { kind: 'plugin', plugin: '@agent-device/limrun' },
    ]);
    expect(connected.stdout + connected.stderr).not.toContain(scopedToken);
    const saved = readRemoteConnectionState(location)!;
    expect(saved.cloudSession).toMatchObject({
      transport: 'plugin',
      plugin: '@agent-device/limrun',
      id: hostedDevice.id,
    });
    expect(readCloudConnection(location)).toMatchObject({ hostedLeaseId: saved.leaseId ?? '-' });
    const generated = fs.readFileSync(saved.remoteConfigPath, 'utf8');
    expect(generated).not.toContain(scopedToken);
    expect(JSON.parse(generated)).toMatchObject({ tenant: 'cloud', session: location.session });
    const attachmentFile = cloudAttachmentPath(location);
    expect(fs.statSync(attachmentFile).mode & 0o077).toBe(0);
    const bind = (suppliedEnv = env) =>
      bindCloudAttachment({
        host: createTestHostEnvironment({ env: suppliedEnv }),
        location,
        flags: { help: false, json: true, version: false },
        session: saved.cloudSession!,
      });
    const attached = await bind();
    expect(ambientCredentialNames(attached.host.env)).toEqual([]);
    expect(attached.host.env.AGENT_DEVICE_HOSTED_ATTACHMENT).not.toContain(scopedToken);
    const daemon = bindHostedDaemon(attached.host, attached.daemonStateDir!);
    expect(daemon.hostedAttachment).toMatchObject({
      plugin: '@agent-device/limrun',
      input: {
        sessionId: hostedDevice.id,
        platform,
        token: scopedToken,
        expiresAt: hostedDevice.deadlineAt,
        data: { apiUrl: instance, ...(platform === 'android' ? { adbWebSocketUrl: adb } : {}) },
      },
    });
    // An idle booked Limrun device keeps the five-minute lease window.
    expect(daemon.leaseEndsAt).toBeUndefined();
    expect(ambientCredentialNames(daemon.host.env)).toEqual([]);
    expect(attached.host.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN).toBeUndefined();
    expect(attached.host.env.AGENT_DEVICE_CLOUD_API_KEY).toBeUndefined();
    expect(attached.host.env.AGENT_DEVICE_CLOUD_API_KEY_ORIGIN).toBeUndefined();
    expect(attached.flags.daemonAuthToken).toBeUndefined();
    expect(attached.daemonStateDir).toMatch(/cloud-connections.*daemon-/);
    writeHostedDaemonRegistration(location);
    let duringDelete: { stops: number; credentialPresent: boolean; phase?: string } | undefined;
    mock.mockImplementationOnce(async () => {
      duringDelete = {
        stops: stop.mock.calls.length,
        credentialPresent: fs.existsSync(attachmentFile),
        phase: readCloudConnection(location)?.phase,
      };
      return new Response(null, { status: 503 });
    });
    expect((await runCliCapture(['disconnect', '--json'], { env })).code).toBe(1);
    expect(duringDelete).toEqual({ stops: 0, credentialPresent: true, phase: 'committed' });
    expect(readCloudConnection(location)).toMatchObject({
      phase: 'committed',
      id: hostedDevice.id,
    });
    await expect(bind()).resolves.toMatchObject({ daemonStateDir: attached.daemonStateDir });
    expect(() => bindHostedDaemon(attached.host, attached.daemonStateDir!)).not.toThrow();
    expect((await runCliCapture(['disconnect', '--json'], { env })).code).toBeNull();
    expect(stop).toHaveBeenCalledOnce();
    expect(readCloudConnection(location)).toBeNull();
    expect(mock.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(2);
  },
);

test.each(['leaseId', 'endedLeaseId'] as const)(
  'a first hosted bind ignores the cached %s',
  async (field) => {
    const env = limrunEnv('current');
    const location = locationOf(env);
    const broker = stubCloudApi();
    broker.mockResolvedValueOnce(Response.json(limrunLease('ios'), { status: 201 }));
    expect((await runCliCapture(args('ios'), { env })).code).toBeNull();
    const state = readRemoteConnectionState(location)!;
    const staleId = 'f'.repeat(32);
    writeRemoteConnectionState({
      stateDir: location.stateDir,
      state: { ...state, leaseId: undefined, [field]: staleId },
    });
    const attachment = await bindCloudAttachment({
      location,
      session: state.cloudSession!,
      host: createTestHostEnvironment({ env }),
      flags: { help: false, json: true, version: false },
    });
    expect(attachment.hostedLease?.id).not.toBe(staleId);
    expect(readCloudConnection(location)?.hostedLeaseId).toBe(attachment.hostedLease?.id);
    const response = await runCliCapture(['artifacts', '--json'], {
      env,
      sendToDaemon: async (request) => {
        if (request.meta?.leaseId) {
          return { ok: false, error: { code: 'UNAUTHORIZED', message: 'Unexpected lease id' } };
        }
        return { ok: true, data: { source: 'daemon', artifacts: [] } };
      },
    });
    expect(response.code, response.stdout).toBeNull();
  },
);

test('debug output uses the hosted attachment daemon log', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const env = limrunEnv('current');
  const location = locationOf(env);
  stubCloudApi().mockResolvedValueOnce(Response.json(limrunLease('ios'), { status: 201 }));
  expect((await runCliCapture(args('ios'), { env })).code).toBeNull();
  const record = readCloudConnection(location)!;
  const paths = resolveDaemonPaths(hostedPluginDaemonDir(location, record));
  fs.mkdirSync(paths.baseDir, { mode: 0o700 });
  fs.writeFileSync(paths.logPath, 'attached startup fixture\n');
  fs.writeFileSync(resolveDaemonPaths(location.stateDir).logPath, 'caller daemon fixture\n');

  const response = await runCliCapture(['artifacts', '--debug'], {
    env,
    sendToDaemon: async () => {
      fs.appendFileSync(paths.logPath, 'attached live fixture\n');
      await vi.advanceTimersByTimeAsync(200);
      return { ok: false, error: { code: 'COMMAND_FAILED', message: 'fixture failure' } };
    },
  });

  expect(response.code).toBe(1);
  expect(response.stdout).toContain('attached live fixture');
  expect(response.stderr).toContain('attached startup fixture');
  expect(response.stderr).not.toContain('caller daemon fixture');
});
