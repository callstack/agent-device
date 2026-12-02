import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import {
  hashRemoteConfigFile,
  writeRemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { runCli } from '../cli.ts';
import type { DaemonRequest, DaemonResponse } from '@agent-device/daemon-client';
import { makeTempWorkspace } from '@agent-device/test-kit';
import type { RemoteConnectionState } from '@agent-device/remote/remote-connection-state';

type RemoteConnectionDaemon = NonNullable<RemoteConnectionState['daemon']>;

vi.mock('@agent-device/plugins/store', async (importOriginal) =>
  (await import('./test-utils/limrun-plugin-store.ts')).storeWithLimrunInstalled(
    importOriginal as () => Promise<typeof import('@agent-device/plugins/store')>,
  ),
);

afterEach(() => {
  vi.restoreAllMocks();
});

class ProcessExit extends Error {}

test.each(['artifact-lookup', 'default'])('artifact query scope in %s', async (session) => {
  const { root, home, project } = makeTempWorkspace();
  const stateDir = path.join(root, 'state');
  const remoteConfigPath = path.join(project, 'remote.json');
  fs.writeFileSync(
    remoteConfigPath,
    JSON.stringify({ leaseId: 'b'.repeat(32), runId: 'current-run' }),
  );
  const now = new Date().toISOString();
  writeRemoteConnectionState({
    stateDir,
    state: {
      version: 1,
      session: 'default',
      remoteConfigPath,
      remoteConfigHash: hashRemoteConfigFile(remoteConfigPath),
      daemon: { baseUrl: 'http://127.0.0.1:7001', transport: 'http' },
      tenant: 'tenant',
      runId: 'current-run',
      leaseId: 'b'.repeat(32),
      leaseProvider: 'browserstack',
      connectedAt: now,
      updatedAt: now,
    },
  });
  const sent: Array<Omit<DaemonRequest, 'token'>> = [];
  const transportForHost = () => async (request: Omit<DaemonRequest, 'token'>) => {
    sent.push(request);
    return {
      ok: true,
      data: { source: 'daemon', status: 'ready', artifacts: [] },
    } satisfies DaemonResponse;
  };
  const host = {
    env: {
      HOME: home,
      PATH: process.env.PATH,
      ...(session === 'artifact-lookup'
        ? { AGENT_DEVICE_DAEMON_BASE_URL: 'http://127.0.0.1:7001' }
        : {}),
    },
    cwd: project,
  };
  vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new ProcessExit();
  }) as never);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const owningLeaseId = 'a'.repeat(32);
  const args = [
    'artifacts',
    '--state-dir',
    stateDir,
    '--session',
    session,
    '--tenant',
    'tenant',
    '--json',
  ];
  const owningRunArgs = [...args, '--run-id', 'owning-run'];
  const deps = { sendToDaemon: vi.fn(), transportForHost };

  await runCli(
    [
      ...args,
      ...(session === 'artifact-lookup' ? ['--provider', 'browserstack'] : []),
      '--provider-session',
      'current-provider-session',
    ],
    deps,
    host,
  );
  await runCli(
    [...args, '--provider', 'testmu', '--provider-session', 'different-provider-session'],
    deps,
    host,
  );
  await runCli([...owningRunArgs, '--lease-id', owningLeaseId], deps, host);
  await runCli(
    [
      ...owningRunArgs,
      '--provider',
      'browserstack',
      '--provider-session',
      'historical-provider-session',
    ],
    deps,
    host,
  );
  await runCli(
    [
      ...owningRunArgs,
      'historical-provider-session',
      '--provider',
      'testmu',
      '--lease-id',
      owningLeaseId,
    ],
    deps,
    host,
  );
  const configPath = path.join(project, 'operator.json');
  fs.writeFileSync(configPath, JSON.stringify({ leaseId: owningLeaseId, runId: 'config-run' }));
  await runCli(
    [...args, '--config', configPath, '--provider', 'browserstack', 'historical-provider-session'],
    deps,
    host,
  );
  await runCli([...args, '--config', configPath], deps, host);
  await runCli(
    [
      ...args,
      ...(session === 'artifact-lookup' ? ['--provider', 'browserstack'] : []),
      'historical-provider-session',
    ],
    deps,
    { ...host, env: { ...host.env, AGENT_DEVICE_RUN_ID: 'env-run' } },
  );

  assert.deepEqual(
    sent.map((request) => ({
      command: request.command,
      daemonBaseUrl: request.flags?.daemonBaseUrl,
      tenantId: request.meta?.tenantId,
      runId: request.meta?.runId,
      leaseId: request.meta?.leaseId,
      provider: request.meta?.leaseProvider,
      providerSessionId: request.flags?.providerSessionId,
    })),
    [
      {
        command: 'artifacts',
        daemonBaseUrl: 'http://127.0.0.1:7001',
        tenantId: 'tenant',
        runId: session === 'default' ? 'current-run' : undefined,
        leaseId: session === 'default' ? 'b'.repeat(32) : undefined,
        provider: 'browserstack',
        providerSessionId: 'current-provider-session',
      },
      {
        command: 'artifacts',
        daemonBaseUrl: 'http://127.0.0.1:7001',
        tenantId: 'tenant',
        runId: undefined,
        leaseId: undefined,
        provider: 'testmu',
        providerSessionId: 'different-provider-session',
      },
      {
        command: 'artifacts',
        daemonBaseUrl: 'http://127.0.0.1:7001',
        tenantId: 'tenant',
        runId: 'owning-run',
        leaseId: owningLeaseId,
        provider: undefined,
        providerSessionId: undefined,
      },
      {
        command: 'artifacts',
        daemonBaseUrl: 'http://127.0.0.1:7001',
        tenantId: 'tenant',
        runId: 'owning-run',
        leaseId: undefined,
        provider: 'browserstack',
        providerSessionId: 'historical-provider-session',
      },
      {
        command: 'artifacts',
        daemonBaseUrl: 'http://127.0.0.1:7001',
        tenantId: 'tenant',
        runId: 'owning-run',
        leaseId: owningLeaseId,
        provider: 'testmu',
        providerSessionId: 'historical-provider-session',
      },
      {
        command: 'artifacts',
        daemonBaseUrl: 'http://127.0.0.1:7001',
        tenantId: 'tenant',
        runId: 'config-run',
        leaseId: owningLeaseId,
        provider: 'browserstack',
        providerSessionId: 'historical-provider-session',
      },
      {
        command: 'artifacts',
        daemonBaseUrl: 'http://127.0.0.1:7001',
        tenantId: 'tenant',
        runId: 'config-run',
        leaseId: owningLeaseId,
        provider: undefined,
        providerSessionId: undefined,
      },
      {
        command: 'artifacts',
        daemonBaseUrl: 'http://127.0.0.1:7001',
        tenantId: 'tenant',
        runId: 'env-run',
        leaseId: undefined,
        provider: 'browserstack',
        providerSessionId: 'historical-provider-session',
      },
    ],
  );
});

test('a CLI run builds one transport, shared by the remote-materialization client and the command client', async () => {
  const { root, home, project } = makeTempWorkspace();
  const stateDir = path.join(root, 'state');
  const remoteConfig = path.join(project, 'remote.json');
  fs.writeFileSync(remoteConfig, JSON.stringify({}), 'utf8');
  const now = new Date().toISOString();
  writeRemoteConnectionState({
    stateDir,
    state: {
      version: 1,
      session: 'transport-run',
      remoteConfigPath: remoteConfig,
      remoteConfigHash: hashRemoteConfigFile(remoteConfig),
      tenant: 'tenant',
      runId: 'run-transport',
      leaseBackend: 'ios-instance',
      leaseProvider: 'limrun',
      platform: 'ios',
      connectedAt: now,
      updatedAt: now,
    },
  });
  const commands: string[] = [];
  const transportForHost = vi.fn(() => async (req: Omit<DaemonRequest, 'token'>) => {
    commands.push(req.command);
    return (
      req.command === 'lease_allocate'
        ? {
            ok: true,
            data: {
              lease: {
                leaseId: 'lease-transport',
                tenantId: 'tenant',
                runId: 'run-transport',
                backend: 'ios-instance',
              },
            },
          }
        : { ok: true, data: {} }
    ) satisfies DaemonResponse;
  });
  const host = { env: { HOME: home, PATH: process.env.PATH }, cwd: project };
  const exitCodes: Array<number | undefined> = [];
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCodes.push(code);
    throw new ProcessExit();
  }) as never);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);

  try {
    // A successful run returns without exiting; a failure that exits or throws fails the test.
    await runCli(
      ['open', '--session', 'transport-run', '--state-dir', stateDir, '--json'],
      { sendToDaemon: vi.fn(), transportForHost },
      host,
    ).catch((error: unknown) => {
      if (!(error instanceof ProcessExit)) throw error;
    });

    assert.deepEqual(exitCodes, [], 'the run completed without exiting');
    assert.ok(commands.includes('lease_allocate'), `materialization ran: ${commands.join(',')}`);
    assert.ok(commands.length > 1, 'the command client sent through the same transport');
    assert.equal(transportForHost.mock.calls.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a connection that recorded checked RPC passes the approved target fingerprint with every request', async () => {
  const { root, home, project } = makeTempWorkspace();
  const stateDir = path.join(root, 'state');
  const remoteConfig = path.join(project, 'remote.json');
  fs.writeFileSync(remoteConfig, JSON.stringify({ daemonRpc: 'checked' }), 'utf8');
  const now = new Date().toISOString();
  writeRemoteConnectionState({
    stateDir,
    state: {
      version: 1,
      session: 'checked-endpoint',
      remoteConfigPath: remoteConfig,
      remoteConfigHash: hashRemoteConfigFile(remoteConfig),
      daemon: { baseUrl: 'http://127.0.0.1:7001', transport: 'http', checkedRpcTarget: 'fp-7001' },
      tenant: 'tenant',
      runId: 'run-checked',
      connectedAt: now,
      updatedAt: now,
    },
  });
  const sent: Array<{ daemonRpc?: string; daemonRpcTarget?: string }> = [];
  const transportForHost = vi.fn(() => async (req: Omit<DaemonRequest, 'token'>) => {
    sent.push({ daemonRpc: req.flags?.daemonRpc, daemonRpcTarget: req.flags?.daemonRpcTarget });
    return { ok: true, data: { sessions: [] } } satisfies DaemonResponse;
  });
  const host = { env: { HOME: home, PATH: process.env.PATH }, cwd: project };
  vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new ProcessExit();
  }) as never);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);

  await runCli(
    ['session', 'list', '--session', 'checked-endpoint', '--state-dir', stateDir, '--json'],
    { sendToDaemon: vi.fn(), transportForHost },
    host,
  );

  // daemon-client sends checked only when this fingerprint names the request's own target.
  assert.deepEqual(sent, [{ daemonRpc: 'checked', daemonRpcTarget: 'fp-7001' }]);
});

test('a connection that recorded checked RPC without a probed endpoint never applies it to a later URL', async () => {
  const { root, home, project } = makeTempWorkspace();
  const stateDir = path.join(root, 'state');
  const remoteConfig = path.join(project, 'remote.json');
  fs.writeFileSync(remoteConfig, JSON.stringify({ daemonRpc: 'checked' }), 'utf8');
  const now = new Date().toISOString();
  // A direct-provider connection carries checked mode, but no daemon URL was probed or recorded.
  writeRemoteConnectionState({
    stateDir,
    state: {
      version: 1,
      session: 'checked-provider',
      remoteConfigPath: remoteConfig,
      remoteConfigHash: hashRemoteConfigFile(remoteConfig),
      daemon: { transport: 'http', rpc: 'checked' } as RemoteConnectionDaemon,
      tenant: 'tenant',
      runId: 'run-provider',
      connectedAt: now,
      updatedAt: now,
    },
  });
  const sent: Array<{ daemonRpc?: string; daemonRpcTarget?: string }> = [];
  const transportForHost = vi.fn(() => async (req: Omit<DaemonRequest, 'token'>) => {
    sent.push({ daemonRpc: req.flags?.daemonRpc, daemonRpcTarget: req.flags?.daemonRpcTarget });
    return { ok: true, data: { sessions: [] } } satisfies DaemonResponse;
  });
  // The endpoint arrives later, through the environment.
  const host = {
    env: {
      HOME: home,
      PATH: process.env.PATH,
      AGENT_DEVICE_DAEMON_BASE_URL: 'http://127.0.0.1:7003',
    },
    cwd: project,
  };
  vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new ProcessExit();
  }) as never);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);

  await runCli(
    ['session', 'list', '--session', 'checked-provider', '--state-dir', stateDir, '--json'],
    { sendToDaemon: vi.fn(), transportForHost },
    host,
  );

  assert.deepEqual(sent, [{ daemonRpc: undefined, daemonRpcTarget: undefined }]);
});
