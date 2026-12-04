import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempWorkspace } from '@agent-device/test-kit';
import { withCommandExecutorOverride } from '@agent-device/host-kit/command';
import { createAgentDeviceClient } from '@agent-device/client';
import type { DaemonResponse } from '@agent-device/daemon-client';
import {
  hashRemoteConfigFile,
  readRemoteConnectionState,
  writeRemoteConnectionState,
  type RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { runCliCapture, type CapturedDaemonRequest } from './cli-capture.ts';
import { startPublicDaemonRuntime } from './test-utils/public-daemon-runtime.ts';

vi.mock('@agent-device/plugins/store', async (importOriginal) =>
  (await import('./test-utils/limrun-plugin-store.ts')).storeWithLimrunInstalled(
    importOriginal as () => Promise<typeof import('@agent-device/plugins/store')>,
  ),
);

const profileResolutions = vi.hoisted(() => ({ count: 0 }));

vi.mock('@agent-device/remote/remote-config-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/remote/remote-config-core')>();
  return {
    ...actual,
    resolveRemoteConfigProfile: (...args: Parameters<typeof actual.resolveRemoteConfigProfile>) => {
      profileResolutions.count += 1;
      return actual.resolveRemoteConfigProfile(...args);
    },
  };
});

// Two agents on one machine share one state dir, and with it the machine-wide active-session pointer
// (#3931). Every command on a leased connection names its session explicitly.

const PROXY_URL = 'http://proxy.example.test/agent-device';

function scopeOf(req: CapturedDaemonRequest, key: string): unknown {
  return req.meta?.[key as keyof typeof req.meta] ?? req.flags?.[key as keyof typeof req.flags];
}

function leaseGateway(req: CapturedDaemonRequest): Promise<DaemonResponse> {
  if (req.command === 'lease_allocate' || req.command === 'lease_heartbeat') {
    const leaseProvider = scopeOf(req, 'leaseProvider');
    return Promise.resolve({
      ok: true,
      data: {
        lease: {
          leaseId: String(scopeOf(req, 'leaseId') ?? `lease-${String(scopeOf(req, 'runId'))}`),
          tenantId: scopeOf(req, 'tenantId') ?? scopeOf(req, 'tenant'),
          runId: scopeOf(req, 'runId'),
          backend: scopeOf(req, 'leaseBackend'),
          leaseProvider,
          clientId: scopeOf(req, 'clientId'),
          deviceKey:
            scopeOf(req, 'deviceKey') ??
            (leaseProvider === 'proxy' ? 'android:mobile:emulator-5554' : undefined),
        },
      },
    });
  }
  if (req.command === 'open') {
    return Promise.resolve({ ok: true, data: { session: req.session, appName: 'Example' } });
  }
  if (req.command === 'snapshot') {
    return Promise.resolve({ ok: true, data: { nodes: [], truncated: false } });
  }
  if (req.command === 'close') return Promise.resolve({ ok: true, data: {} });
  if (req.command === 'lease_release')
    return Promise.resolve({ ok: true, data: { released: true } });
  throw new Error(`unexpected daemon command: ${req.command}`);
}

type Workspace = { root: string; home: string; project: string; stateDir: string };

function workspace(): Workspace {
  const { root, home, project } = makeTempWorkspace();
  return { root, home, project, stateDir: path.join(root, 'state') };
}

async function runAgentCommand(
  workspace: Workspace,
  argv: string[],
  env: Record<string, string> = {},
) {
  return await runCliCapture([...argv, '--state-dir', workspace.stateDir, '--json'], {
    cwd: workspace.project,
    env: { HOME: workspace.home, ...env },
    sendToDaemon: leaseGateway,
  });
}

async function connectProxy(workspace: Workspace, session: string): Promise<void> {
  const result = await runAgentCommand(workspace, [
    'connect',
    'proxy',
    '--daemon-base-url',
    PROXY_URL,
    '--platform',
    'android',
    '--session',
    session,
  ]);
  assert.equal(result.code, null, result.stdout);
  assert.equal(JSON.parse(result.stdout).data.session, session);
}

function assertSessionRequired(result: Awaited<ReturnType<typeof runAgentCommand>>): void {
  assert.equal(result.code, 1);
  assert.deepEqual(result.calls, []);
  const error = JSON.parse(result.stdout).error;
  assert.equal(error.code, 'INVALID_ARGS');
  assert.equal(error.details.reason, 'REMOTE_SESSION_REQUIRED');
  assert.match(error.message, /--session/);
  assert.match(error.message, /AGENT_DEVICE_SESSION/);
}

function leaseIdOf(call: CapturedDaemonRequest | undefined): unknown {
  return call && scopeOf(call, 'leaseId');
}

function writeStoredConnection(
  workspace: Workspace,
  state: Pick<RemoteConnectionState, 'session' | 'tenant' | 'runId'> &
    Partial<RemoteConnectionState>,
): void {
  const remoteConfigPath = path.join(workspace.project, `${state.session}.remote.json`);
  fs.writeFileSync(remoteConfigPath, JSON.stringify({}));
  const now = new Date().toISOString();
  writeRemoteConnectionState({
    stateDir: workspace.stateDir,
    state: {
      version: 1,
      remoteConfigPath,
      remoteConfigHash: hashRemoteConfigFile(remoteConfigPath),
      connectedAt: now,
      updatedAt: now,
      ...state,
    },
  });
}

// The reader replays each captured allocation exactly as the CLI sent it, so it proves what the
// daemon answers that caller. An owner that sends the lease id of a live run binding gets that
// lease back; a caller that repeats the binding's labels without that id is refused as contention.
async function replayLeaseAllocationsOnRealDaemon(
  allocations: CapturedDaemonRequest[],
): Promise<Array<{ leaseId?: string; error?: unknown }>> {
  const daemon = await startPublicDaemonRuntime({ serverMode: 'http' });
  try {
    const client = createAgentDeviceClient({
      daemonBaseUrl: daemon.baseUrl,
      daemonAuthToken: daemon.runtime.token,
      daemonTransport: 'http',
    });
    const results: Array<{ leaseId?: string; error?: unknown }> = [];
    for (const allocate of allocations) {
      const requestedLeaseId = scopeOf(allocate, 'leaseId');
      try {
        const lease = await client.leases.allocate({
          tenant: String(scopeOf(allocate, 'tenantId')),
          runId: String(scopeOf(allocate, 'runId')),
          leaseBackend: 'android-instance',
          leaseProvider: 'proxy',
          clientId: String(scopeOf(allocate, 'clientId')),
          session: String(allocate.session),
          ...(requestedLeaseId === undefined ? {} : { leaseId: String(requestedLeaseId) }),
        });
        results.push({ leaseId: lease.leaseId });
      } catch (error) {
        results.push({ error });
      }
    }
    return results;
  } finally {
    await daemon.close();
  }
}

test('the Node client is refused a provider lease until it names a session', async () => {
  const daemon = await startPublicDaemonRuntime({ serverMode: 'http' });
  const connection = {
    daemonBaseUrl: daemon.baseUrl,
    daemonAuthToken: daemon.runtime.token,
    daemonTransport: 'http',
  } as const;
  const lease = {
    tenant: 'acme',
    runId: 'run-a',
    leaseBackend: 'android-instance',
    leaseProvider: 'proxy',
    clientId: 'client-a',
  } as const;
  try {
    await assert.rejects(
      createAgentDeviceClient(connection).leases.allocate(lease),
      (error: { details?: { reason?: string } }) =>
        error.details?.reason === 'REMOTE_SESSION_REQUIRED',
    );

    const named = createAgentDeviceClient({ ...connection, session: 'agent-a' });
    const leaseId = (await named.leases.allocate(lease)).leaseId;
    assert.ok(leaseId);
    const namedPerCall = await createAgentDeviceClient(connection).leases.allocate({
      ...lease,
      leaseId,
      session: 'agent-a',
    });
    assert.equal(namedPerCall.leaseId, leaseId);
  } finally {
    await daemon.close();
  }
});

function allocationOf(result: Awaited<ReturnType<typeof runAgentCommand>>): CapturedDaemonRequest {
  const allocate = result.calls.find((call) => call.command === 'lease_allocate');
  assert.ok(allocate, result.stdout);
  return allocate;
}

test("a second agent on the same proxy never reaches the first agent's connection", async () => {
  const shared = workspace();
  await connectProxy(shared, 'agent-a');
  const openA = await runAgentCommand(shared, ['open', 'com.example', '--session', 'agent-a']);
  assert.equal(openA.code, null, openA.stdout);
  const leaseA = leaseIdOf(openA.calls.find((call) => call.command === 'open'));

  await connectProxy(shared, 'agent-b');
  const openB = await runAgentCommand(shared, ['open', 'com.example', '--session', 'agent-b']);
  assert.equal(openB.code, null, openB.stdout);
  const [first, second] = await replayLeaseAllocationsOnRealDaemon([
    allocationOf(openA),
    allocationOf(openB),
  ]);
  assert.ok(first && second);
  assert.equal(first.error, undefined, String(first.error));
  assert.equal(second.error, undefined, String(second.error));
  assert.ok(first.leaseId && second.leaseId);
  assert.notEqual(first.leaseId, second.leaseId);

  // The pointer now names B's connection; a command that names no session must never reach it.
  const batchSteps = '[{"command":"snapshot","input":{}}]';
  for (const command of [
    ['snapshot'],
    ['batch', '--steps', batchSteps],
    ['close'],
    ['disconnect'],
  ]) {
    assertSessionRequired(await runAgentCommand(shared, command));
  }

  const byFlag = await runAgentCommand(shared, ['snapshot', '--session', 'agent-a']);
  assert.equal(byFlag.code, null, byFlag.stdout);
  assert.equal(leaseIdOf(byFlag.calls.at(-1)), leaseA);

  const byEnv = await runAgentCommand(shared, ['snapshot'], { AGENT_DEVICE_SESSION: 'agent-a' });
  assert.equal(byEnv.code, null, byEnv.stdout);
  assert.equal(leaseIdOf(byEnv.calls.at(-1)), leaseA);

  const close = await runAgentCommand(shared, ['close', '--session', 'agent-a']);
  assert.equal(close.code, null, close.stdout);
  const closeCall = close.calls.find((call) => call.command === 'close');
  assert.equal(closeCall?.session, 'agent-a');
  assert.equal(leaseIdOf(closeCall), leaseA);

  const disconnect = await runAgentCommand(shared, ['disconnect', '--session', 'agent-a']);
  assert.equal(disconnect.code, null, disconnect.stdout);
  assert.equal(readRemoteConnectionState({ stateDir: shared.stateDir, session: 'agent-a' }), null);
  assert.ok(readRemoteConnectionState({ stateDir: shared.stateDir, session: 'agent-b' }));

  fs.rmSync(shared.root, { recursive: true, force: true });
});

test('a leased connect or remote config is refused without a session before anything is leased', async () => {
  const solo = workspace();
  const remoteConfig = path.join(solo.project, 'proxy.remote.json');
  fs.writeFileSync(
    remoteConfig,
    JSON.stringify({
      daemonBaseUrl: PROXY_URL,
      tenant: 'proxy',
      runId: 'proxy-run',
      leaseProvider: 'proxy',
      clientId: 'client-1',
      platform: 'android',
    }),
  );
  const batchSteps = '[{"command":"open","input":{"app":"com.example"}}]';

  for (const command of [
    ['connect', 'proxy', '--daemon-base-url', PROXY_URL, '--platform', 'android'],
    ['connect'],
    ['connect', '--remote-config', remoteConfig],
    ['open', 'com.example', '--remote-config', remoteConfig],
    ['batch', '--steps', batchSteps, '--remote-config', remoteConfig],
    ['close', '--remote-config', remoteConfig],
    ['disconnect', '--remote-config', remoteConfig],
    ['connection', 'status', '--remote-config', remoteConfig],
  ]) {
    assertSessionRequired(await runAgentCommand(solo, command));
  }
  assert.equal(fs.existsSync(path.join(solo.stateDir, 'remote-connections')), false);

  fs.rmSync(solo.root, { recursive: true, force: true });
});

test('a session-less command on a device-cloud connection is refused like one on a proxy', async () => {
  const shared = workspace();
  for (const session of ['limrun-a', 'limrun-b']) {
    writeStoredConnection(shared, {
      session,
      tenant: 'limrun',
      runId: `run-${session}`,
      leaseBackend: 'ios-instance',
      leaseProvider: 'limrun',
      platform: 'ios',
    });
  }

  assertSessionRequired(await runAgentCommand(shared, ['snapshot']));

  const named = await runAgentCommand(shared, ['snapshot', '--session', 'limrun-a']);
  assert.equal(named.code, null, named.stdout);
  assert.equal(named.calls.at(-1)?.command, 'snapshot');
  assert.equal(scopeOf(named.calls.at(-1)!, 'runId'), 'run-limrun-a');

  fs.rmSync(shared.root, { recursive: true, force: true });
});

test('a session named by flag, env or config never falls back onto the pointer', async () => {
  const shared = workspace();
  await connectProxy(shared, 'agent-a');
  writeStoredConnection(shared, {
    session: 'adc-generic',
    tenant: 'acme',
    runId: 'run-generic',
    leaseId: 'lease-generic',
    leaseBackend: 'android-instance',
    platform: 'android',
  });
  fs.writeFileSync(
    path.join(shared.project, 'agent-device.json'),
    JSON.stringify({ session: 'agent-config' }),
  );

  for (const [argv, env] of [
    [['snapshot', '--session', 'agent-flag'], {}],
    [['snapshot'], { AGENT_DEVICE_SESSION: 'agent-env' }],
    [['snapshot'], {}],
  ] as const) {
    const result = await runAgentCommand(shared, [...argv], env);
    assert.equal(result.code, null, result.stdout);
    assert.deepEqual(
      result.calls.map((call) => call.command),
      ['snapshot'],
    );
    assert.equal(result.calls[0]?.meta?.sessionExplicit, true);
    assert.equal(scopeOf(result.calls[0]!, 'tenantId'), undefined);
    assert.equal(leaseIdOf(result.calls[0]), undefined);
  }

  fs.rmSync(shared.root, { recursive: true, force: true });
});

test('a macos-app remote config with a host-allocated lease needs a session and keeps its scope', async () => {
  const solo = workspace();
  const remoteConfig = path.join(solo.project, 'macos-app.remote.json');
  fs.writeFileSync(
    remoteConfig,
    JSON.stringify({
      daemonBaseUrl: PROXY_URL,
      tenant: 'host',
      runId: 'host-run',
      leaseId: 'abc123abc123abc1',
      leaseBackend: 'macos-app',
      leaseProvider: 'proxy',
      clientId: 'client-1',
      deviceKey: 'com.example@4242',
      platform: 'macos',
    }),
  );
  assertSessionRequired(
    await runAgentCommand(solo, ['open', 'com.example', '--remote-config', remoteConfig]),
  );

  const open = await runAgentCommand(solo, [
    'open',
    'com.example',
    '--session',
    'agent-a',
    '--remote-config',
    remoteConfig,
  ]);
  assert.equal(open.code, null, open.stdout);
  const lease = open.calls.find((call) => call.command.startsWith('lease_'));
  assert.ok(lease, open.stdout);
  assert.equal(scopeOf(lease, 'runId'), 'host-run');
  assert.equal(scopeOf(lease, 'leaseId'), 'abc123abc123abc1');
  assert.equal(scopeOf(open.calls.at(-1)!, 'runId'), 'host-run');

  fs.rmSync(solo.root, { recursive: true, force: true });
});

test('a command that takes no session runs while a leased connection is active', async () => {
  const solo = workspace();
  writeStoredConnection(solo, {
    session: 'limrun-a',
    tenant: 'limrun',
    runId: 'run-limrun-a',
    leaseBackend: 'ios-instance',
    leaseProvider: 'limrun',
    platform: 'ios',
  });

  // The active leased connection still makes a connection command name its session...
  assertSessionRequired(await runAgentCommand(solo, ['snapshot']));
  // ...but `auth` and `web` run on no connection, and `--session` is not one of their flags.
  const environments: Record<string, string>[] = [{}, { AGENT_DEVICE_SESSION: 'demo' }];
  for (const env of environments) {
    const auth = await runAgentCommand(solo, ['auth', 'status'], env);
    assert.equal(auth.code, null, auth.stdout);
    assert.equal(JSON.parse(auth.stdout).data.authenticated, false);
    assert.deepEqual(auth.calls, []);

    const doctor = await withCommandExecutorOverride(
      async () => ({ stdout: 'ok', stderr: '', exitCode: 0 }),
      async () => await runAgentCommand(solo, ['web', 'doctor'], env),
    );
    // On 0.22 `web` lives in the @agent-device/web plugin: the command gets past the session rule and
    // stops at the plugin check, not at a session requirement.
    assert.equal(
      JSON.parse(doctor.stdout).error?.details?.reason,
      'plugin-not-installed',
      doctor.stdout,
    );
    assert.deepEqual(doctor.calls, []);
  }

  fs.rmSync(solo.root, { recursive: true, force: true });
});

test('a command that takes no session rejects --remote-config without reading or leasing', async () => {
  const solo = workspace();
  const remoteConfig = path.join(solo.project, 'generic.remote.json');
  fs.writeFileSync(
    remoteConfig,
    JSON.stringify({
      daemonBaseUrl: PROXY_URL,
      tenant: 'acme',
      runId: 'run-generic',
      leaseBackend: 'android-instance',
      platform: 'android',
    }),
  );

  // `auth` takes no session and drops `--remote-config`: neither generic nor leased profiles are read or leased.
  const resolutionsBefore = profileResolutions.count;
  for (const profile of [remoteConfig, writeLeasedProfile(solo)]) {
    const auth = await runAgentCommand(solo, ['auth', 'status', '--remote-config', profile]);
    assert.equal(auth.code, 1, auth.stdout);
    const error = JSON.parse(auth.stdout).error;
    assert.equal(error.code, 'INVALID_ARGS');
    assert.match(error.message, /Flag --remote-config is not supported for command auth\./);
    assert.deepEqual(auth.calls, []);
    assert.equal(readRemoteConnectionState({ stateDir: solo.stateDir, session: 'default' }), null);
  }
  assert.equal(profileResolutions.count, resolutionsBefore);

  // The same profile does lease for a command that takes a session.
  const open = await runAgentCommand(solo, [
    'open',
    'com.example',
    '--remote-config',
    remoteConfig,
  ]);
  assert.equal(open.code, null, open.stdout);
  assert.ok(
    open.calls.some((call) => call.command === 'lease_allocate'),
    open.stdout,
  );
  assert.notEqual(readRemoteConnectionState({ stateDir: solo.stateDir, session: 'default' }), null);

  fs.rmSync(solo.root, { recursive: true, force: true });
});

function writeLeasedProfile(workspace: Workspace): string {
  const remoteConfig = path.join(workspace.project, 'shared.remote.json');
  fs.writeFileSync(
    remoteConfig,
    JSON.stringify({
      daemonBaseUrl: PROXY_URL,
      tenant: 'proxy',
      runId: 'proxy-run',
      leaseProvider: 'proxy',
      clientId: 'client-1',
      platform: 'android',
    }),
  );
  return remoteConfig;
}

const COLLIDING_SESSIONS = ['\uD800', '\uD801'] as const;

// UTF-8 writes both lone surrogates as U+FFFD, so a digest of the UTF-8 name gave both sessions one
// client and run, and the second one the first one's lease.
test.each(['a leased remote config', 'connect proxy'])(
  'sessions whose names collide in UTF-8 get and release leases of their own through %s',
  async (route) => {
    const shared = workspace();
    const profileArgs =
      route === 'connect proxy' ? [] : ['--remote-config', writeLeasedProfile(shared)];
    const opens = [];
    for (const session of COLLIDING_SESSIONS) {
      if (route === 'connect proxy') await connectProxy(shared, session);
      const open = await runAgentCommand(shared, [
        'open',
        'com.example',
        '--session',
        session,
        ...profileArgs,
      ]);
      assert.equal(open.code, null, open.stdout);
      opens.push(allocationOf(open));
    }
    const [first, second] = opens;
    assert.ok(first && second);
    for (const key of ['runId', 'clientId', 'leaseId']) {
      assert.notEqual(scopeOf(first, key), scopeOf(second, key), key);
    }
    const leases = await replayLeaseAllocationsOnRealDaemon([first, second]);
    assert.deepEqual(
      leases.map((lease) => lease.leaseId),
      [scopeOf(first, 'leaseId'), scopeOf(second, 'leaseId')],
    );

    const disconnect = await runAgentCommand(shared, [
      'disconnect',
      '--session',
      COLLIDING_SESSIONS[0],
    ]);
    assert.equal(disconnect.code, null, disconnect.stdout);
    assert.deepEqual(
      disconnect.calls
        .filter((call) => call.command === 'lease_release')
        .map((call) => [scopeOf(call, 'leaseId'), scopeOf(call, 'runId')]),
      [[scopeOf(first, 'leaseId'), scopeOf(first, 'runId')]],
    );
    const kept = readRemoteConnectionState({
      stateDir: shared.stateDir,
      session: COLLIDING_SESSIONS[1],
    });
    assert.equal(kept?.leaseId, scopeOf(second, 'leaseId'));

    fs.rmSync(shared.root, { recursive: true, force: true });
  },
);

/** The digest earlier builds derived: the first 16 hex characters of SHA-256 over UTF-8. */
function earlierDigest(identity: string): string {
  return crypto.createHash('sha256').update(identity, 'utf8').digest('hex').slice(0, 16);
}

/** Rewrites a saved connection, and its generated profile if any, as an earlier build saved it. */
function saveWithEarlierScope(workspace: Workspace, route: string, session: string) {
  const location = { stateDir: workspace.stateDir, session };
  const state = readRemoteConnectionState(location);
  assert.ok(state?.clientId);
  let earlier: RemoteConnectionState;
  if (route === 'connect proxy') {
    const clientId = earlierDigest([workspace.stateDir, PROXY_URL, session].join('\0'));
    const profile = fs
      .readFileSync(state.remoteConfigPath, 'utf8')
      .replaceAll(state.clientId, clientId);
    const remoteConfigPath = path.join(
      path.dirname(state.remoteConfigPath),
      'proxy-0123456789abcdef.json',
    );
    fs.writeFileSync(remoteConfigPath, profile);
    earlier = {
      ...state,
      clientId,
      runId: `proxy-${clientId}`,
      remoteConfigPath,
      remoteConfigHash: hashRemoteConfigFile(remoteConfigPath),
    };
  } else {
    const digest = earlierDigest(session);
    earlier = { ...state, clientId: `client-1.${digest}`, runId: `proxy-run.${digest}` };
  }
  writeRemoteConnectionState({ stateDir: workspace.stateDir, state: earlier });
  return earlier;
}

test.each(['a leased remote config', 'connect proxy'])(
  'a reconnect through %s keeps the scope its saved connection holds, and --force replaces it',
  async (route) => {
    const shared = workspace();
    const session = COLLIDING_SESSIONS[0];
    const remoteConfig = writeLeasedProfile(shared);
    const connect = async (...extra: string[]) => {
      const result = await runAgentCommand(shared, [
        'connect',
        ...(route === 'connect proxy'
          ? ['proxy', '--daemon-base-url', PROXY_URL, '--platform', 'android']
          : ['--remote-config', remoteConfig]),
        '--session',
        session,
        ...extra,
      ]);
      assert.equal(result.code, null, result.stdout);
      return readRemoteConnectionState({ stateDir: shared.stateDir, session });
    };
    await connect();
    const earlier = saveWithEarlierScope(shared, route, session);

    const reconnected = await connect();
    assert.equal(reconnected?.clientId, earlier.clientId);
    assert.equal(reconnected?.runId, earlier.runId);

    const replaced = await connect('--force');
    assert.notEqual(replaced?.clientId, earlier.clientId);
    assert.notEqual(replaced?.runId, earlier.runId);

    fs.rmSync(shared.root, { recursive: true, force: true });
  },
);

// The same session in a fresh state dir has no saved lease id, so its CLI re-open allocates with a
// fresh id under the same labels. The daemon refuses that as contention (#4909): the labels are not
// the credential, the lease id is, and the fresh state has lost it.
test('sessions sharing one leased profile get leases of their own, and a fresh-state re-open is refused', async () => {
  const shared = workspace();
  const remoteConfig = writeLeasedProfile(shared);
  const openA = await runAgentCommand(shared, [
    'open',
    'com.example',
    '--session',
    'agent-a',
    '--remote-config',
    remoteConfig,
  ]);
  assert.equal(openA.code, null, openA.stdout);
  const connectB = await runAgentCommand(shared, [
    'connect',
    '--remote-config',
    remoteConfig,
    '--session',
    'agent-b',
  ]);
  assert.equal(connectB.code, null, connectB.stdout);
  const openB = await runAgentCommand(shared, ['open', 'com.example', '--session', 'agent-b']);
  assert.equal(openB.code, null, openB.stdout);

  // The same session in a fresh state dir: its client and run come out the same.
  const fresh = { ...shared, stateDir: path.join(shared.root, 'fresh-state') };
  const openAAgain = await runAgentCommand(fresh, [
    'open',
    'com.example',
    '--session',
    'agent-a',
    '--remote-config',
    remoteConfig,
  ]);
  assert.equal(openAAgain.code, null, openAAgain.stdout);

  const [first, second, again] = await replayLeaseAllocationsOnRealDaemon([
    allocationOf(openA),
    allocationOf(openB),
    allocationOf(openAAgain),
  ]);
  assert.ok(first && second && again);
  assert.equal(first.error, undefined, String(first.error));
  assert.equal(second.error, undefined, String(second.error));
  assert.ok(first.leaseId && second.leaseId);
  assert.notEqual(first.leaseId, second.leaseId);
  // The fresh-state re-open repeats agent-a's labels with a new id and no credential.
  assert.equal(again.leaseId, undefined);
  const refusal = again.error as { code?: string; details?: { leaseId?: string; reason?: string } };
  assert.equal(refusal.code, 'DEVICE_IN_USE');
  assert.equal(refusal.details?.reason, 'DEVICE_LEASE_BUSY');
  assert.equal(refusal.details?.leaseId, undefined);

  fs.rmSync(shared.root, { recursive: true, force: true });
});

// The credential is the lease id: a re-open that replays the CLI's allocation, which names its id,
// gets that same lease back instead of contention.
test('a re-open that sends the lease id it saved gets its live lease back', async () => {
  const shared = workspace();
  const remoteConfig = writeLeasedProfile(shared);
  const openA = await runAgentCommand(shared, [
    'open',
    'com.example',
    '--session',
    'agent-a',
    '--remote-config',
    remoteConfig,
  ]);
  assert.equal(openA.code, null, openA.stdout);
  const allocation = allocationOf(openA);
  const savedLeaseId = scopeOf(allocation, 'leaseId');
  assert.equal(typeof savedLeaseId, 'string');

  const [created, resumed] = await replayLeaseAllocationsOnRealDaemon([allocation, allocation]);
  assert.ok(created && resumed);
  assert.equal(created.error, undefined, String(created.error));
  assert.equal(resumed.error, undefined, String(resumed.error));
  assert.equal(resumed.leaseId, savedLeaseId);

  fs.rmSync(shared.root, { recursive: true, force: true });
});

test('a refused leased remote config is resolved only once, by the parser', async () => {
  const solo = workspace();
  const remoteConfig = writeLeasedProfile(solo);
  profileResolutions.count = 0;

  assertSessionRequired(
    await runAgentCommand(solo, ['open', 'com.example', '--remote-config', remoteConfig]),
  );
  assert.ok(profileResolutions.count <= 1, `resolved ${profileResolutions.count} times`);

  fs.rmSync(solo.root, { recursive: true, force: true });
});

test('an unnamed disconnect on a non-leased remote config still uses the pointer', async () => {
  const solo = workspace();
  writeStoredConnection(solo, {
    session: 'adc-generic',
    tenant: 'acme',
    runId: 'run-generic',
    leaseBackend: 'android-instance',
    platform: 'android',
  });
  const remoteConfig = path.join(solo.project, 'adc-generic.remote.json');

  const disconnect = await runAgentCommand(solo, ['disconnect', '--remote-config', remoteConfig]);
  assert.equal(disconnect.code, null, disconnect.stdout);
  assert.equal(JSON.parse(disconnect.stdout).data.session, 'adc-generic');
  assert.equal(
    readRemoteConnectionState({ stateDir: solo.stateDir, session: 'adc-generic' }),
    null,
  );

  fs.rmSync(solo.root, { recursive: true, force: true });
});

test('connect --session= refuses a different saved lease scope without force', async () => {
  const shared = workspace();
  const firstProfile = writeLeasedProfile(shared);
  const secondProfile = path.join(shared.project, 'replacement.json');
  fs.writeFileSync(
    secondProfile,
    JSON.stringify({
      ...JSON.parse(fs.readFileSync(firstProfile, 'utf8')),
      runId: 'replacement',
    }),
  );

  const connect = (profile: string) =>
    runAgentCommand(shared, ['connect', '--remote-config', profile, '--session=']);
  const first = await connect(firstProfile);
  assert.equal(first.code, null, first.stdout);
  const location = { stateDir: shared.stateDir, session: '' };
  const saved = readRemoteConnectionState(location);
  assert.ok(saved);

  const second = await connect(secondProfile);
  assert.equal(second.code, 1, second.stdout);
  assert.match(JSON.parse(second.stdout).error.message, /--force/);
  assert.deepEqual(readRemoteConnectionState(location), saved);
});
