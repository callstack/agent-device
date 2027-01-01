import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { startDaemonRuntime } from '@agent-device/daemon';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import type { DeviceLease } from '@agent-device/contracts/device';
import { getProviderPluginDeclaration } from '@agent-device/contracts/provider-plugin-catalog';
import {
  createTestHostEnvironment,
  mkdtempForTestSync,
  selectPlugin,
} from '@agent-device/test-kit';
import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import { installWorkspaceReplayPlugins } from '../../scripts/install-workspace-replay-plugins.ts';
import {
  bindCloudAttachment,
  bindHostedDaemon,
  replacePluginAttachment,
} from '../cli/connection/cloud-attachment.ts';
import {
  cloudAttachmentPath,
  readCloudConnection,
  writeCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { hostedPluginDaemonDir } from '../cli/connection/cloud-plugin-attachment.ts';
import { createDaemonRuntimeDeps } from '../daemon-composition.ts';
import { hostedReadinessReply, runCliCapture } from './cli-capture.ts';
import { attachmentDaemon, postToDaemon } from './cli-cloud-attachment-daemon.fixtures.ts';
import { writeHostedDaemonRegistration } from './cli-cloud-limrun.fixtures.ts';
import {
  cloudEnv,
  hostedDevice,
  locationOf,
  stubFetchWithReceipts,
} from './cli-cloud-session.fixtures.ts';

// A plugin package that no release catalog lists: a new provider needs no core edit to be booked.
const PACKAGE = '@fixture-vendor/hosted-device';
const PROVIDER = 'fixture-cloud';
const token = 'fixture-scoped-credential-1';
const renewedToken = 'fixture-scoped-credential-2';
const accountKey = 'fixture-ambient-account-key';

const { stop } = vi.hoisted(() => ({ stop: vi.fn(async () => undefined) }));

vi.mock('@agent-device/daemon-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/daemon-client')>()),
  stopRecordedDaemon: stop,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  stop.mockReset();
});

/**
 * The fictitious provider: `bind` records its input and `setup` records that it ran. The attached
 * runtime reads nothing from the environment.
 */
function installFixturePlugin(home: string, records: string, keepsIdleDevice?: boolean): void {
  selectPlugin(
    home,
    PACKAGE,
    `import fs from 'node:fs';
    import path from 'node:path';
    const records = ${JSON.stringify(records)};
    const runtime = () => ({
      runtime: { provider: ${JSON.stringify(PROVIDER)},
        ownsDevice: () => false, getInteractor: () => undefined,
        deviceInventoryProvider: async () => [], leaseLifecycle: {}, shutdown: async () => {} },
      platformModule: { owner: { kind: 'provider-runtime', provider: ${JSON.stringify(PROVIDER)}, instance: 'fixture' },
        loadRuntime: async () => { throw new Error('lazy'); } },
    });
    export default () => ({
      apiVersion: 3,
      contributes: [{
        kind: 'provider',
        provider: ${JSON.stringify(PROVIDER)},
        credentials: { variables: ['FIXTURE_ACCOUNT_KEY'] },
        hostedAttachment: {
          keepsIdleDevice: ${keepsIdleDevice},
          inspect: (input) => {
            if (input.data.form !== 'mobile' && input.data.form !== 'tv') throw new Error('invalid');
            return { target: input.data.form, assignment: input.data.device ?? 'fixture-device' };
          },
          bind: async (host, input) => {
            if (input.data.reject) throw host.createError('UNAUTHORIZED', 'rejected', { reason: 'cloud_attachment_token_rejected' });
            fs.writeFileSync(path.join(records, 'bind.json'), JSON.stringify({ input, accountKey: host.env.FIXTURE_ACCOUNT_KEY ?? null }));
            return runtime();
          },
        },
        setup: async () => {
          fs.writeFileSync(path.join(records, 'setup.json'), 'setup');
          return runtime();
        },
      }],
    });`,
  );
}

function fixtureEnv(keepsIdleDevice?: boolean) {
  const home = mkdtempForTestSync('hosted-plugin-home-');
  const records = mkdtempForTestSync('hosted-plugin-records-');
  installFixturePlugin(home, records, keepsIdleDevice);
  return {
    env: { ...cloudEnv(), AGENT_DEVICE_HOME: home, FIXTURE_ACCOUNT_KEY: accountKey },
    home,
    records,
  };
}

/** The host that starts the attachment daemon of a booked generation. */
function daemonHost(env: ReturnType<typeof fixtureEnv>['env'], generation: string) {
  const location = locationOf(env);
  const stateDir = hostedPluginDaemonDir(location, { generation });
  const host = createTestHostEnvironment({
    env: {
      ...env,
      AGENT_DEVICE_STATE_DIR: stateDir,
      AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
      AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
      AGENT_DEVICE_HOSTED_ATTACHMENT: JSON.stringify({ ...location, generation }),
    },
  });
  return { host, stateDir };
}

/** The same session from a plugin store without the package, as after `plugins remove`. */
function withoutPlugin(env: ReturnType<typeof fixtureEnv>['env']) {
  return { ...env, AGENT_DEVICE_HOME: mkdtempForTestSync('hosted-plugin-removed-') };
}

function pluginSession(credential = token) {
  return {
    ...hostedDevice,
    vendor: 'fixture-offering',
    transport: 'plugin',
    platform: 'android',
    attach: {
      kind: 'plugin',
      plugin: PACKAGE,
      token: credential,
      expiresAt: hostedDevice.deadlineAt,
      data: { form: 'tv' },
    },
  };
}

type Reply = Response | (() => Response);

/** The cloud API: one create answer, reattach answers in order, and 204 for every release. */
function stubCloud(reattach: Reply[] = []) {
  const calls: { method: string; url: URL; body?: unknown }[] = [];
  const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
    calls.push({
      method: init.method ?? 'GET',
      url,
      body: init.body && JSON.parse(String(init.body)),
    });
    if (init.method === 'POST') return Response.json(pluginSession(), { status: 201 });
    if (init.method === 'GET' && url.searchParams.get('attach') === '1') {
      const next = reattach.shift();
      if (!next) throw new Error('unexpected reattach');
      return typeof next === 'function' ? next() : next;
    }
    if (init.method === 'GET') return Response.json({ id: hostedDevice.id, state: 'running' });
    return new Response(null, { status: 204 });
  });
  stubFetchWithReceipts(fetchMock);
  return calls;
}

const connect = ['connect', 'cloud', '--platform', 'android', '--json'];

function savedFiles(directory: string): string[] {
  return fs
    .readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

test('the fictitious package is absent from the release catalog', () => {
  expect(getProviderPluginDeclaration(PROVIDER)).toBeUndefined();
});

test.each([
  ['replay', 'ad'],
  ['test', 'ad'],
  ['replay', 'maestro'],
] as const)(
  '%s reports unavailable %s execution on a provider-only attachment daemon',
  async (command, backend) => {
    const { env, home } = fixtureEnv();
    installWorkspaceReplayPlugins(env, true);
    const maestro = backend === 'maestro';
    stubCloud();
    expect((await runCliCapture(connect, { env })).code).toBeNull();
    const flow = path.join(home, maestro ? 'flow.yaml' : 'flow.ad');
    fs.writeFileSync(flow, maestro ? 'appId: example.app\n---\n- launchApp\n' : 'wait 1\n');
    const result = await runCliCapture(
      [command, flow, ...(maestro ? ['--maestro'] : []), '--json'],
      {
        env,
        sendToDaemon: attachmentDaemon(env),
      },
    );
    expect(result.code, result.stdout).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatchObject({
      code: 'UNSUPPORTED_OPERATION',
      details: { reason: 'hosted_replay_unavailable', backend },
    });
  },
);

test('connects through an installed package the catalog never lists and keeps its credential private', async () => {
  const { env, records } = fixtureEnv();
  const location = locationOf(env);
  const cloud = stubCloud();

  const connected = await runCliCapture(connect, { env });

  expect(connected.code, connected.stdout).toBeNull();
  expect(cloud[0]?.body).toMatchObject({
    accepts: ['agent-device-daemon', { kind: 'plugin', plugin: PACKAGE }],
  });
  const allocation = connected.calls.find(({ command }) => command === 'lease_allocate');
  expect(allocation?.meta).toMatchObject({
    leaseProvider: PROVIDER,
    leaseBackend: 'android-instance',
  });
  expect(allocation?.flags?.target).toBe('tv');
  expect(readRemoteConnectionState(location)?.cloudSession).toMatchObject({
    transport: 'plugin',
    plugin: PACKAGE,
  });
  const attachmentFile = cloudAttachmentPath(location);
  expect(fs.statSync(attachmentFile).mode & 0o077).toBe(0);
  expect(connected.stdout + connected.stderr).not.toContain(token);
  expect(
    savedFiles(location.stateDir).filter((file) => fs.readFileSync(file, 'utf8').includes(token)),
  ).toEqual([attachmentFile]);

  // The attachment daemon binds exactly the named package, never its direct setup.
  const state = readRemoteConnectionState(location)!;
  const attached = await bindCloudAttachment({
    location,
    session: state.cloudSession!,
    host: createTestHostEnvironment({ env }),
    flags: { help: false, json: true, version: false },
  });
  expect(attached.host.env.FIXTURE_ACCOUNT_KEY).toBeUndefined();
  expect(Object.values(attached.host.env)).not.toContain(token);
  const stateDir = resolveDaemonPaths(attached.daemonStateDir).baseDir;
  const host = createTestHostEnvironment({
    env: { ...attached.host.env, AGENT_DEVICE_STATE_DIR: stateDir },
  });
  let providers: readonly string[] | undefined;
  const runtime = await startDaemonRuntime({
    host,
    bindAttachment: async (directory) => bindHostedDaemon(host, directory),
    ownership: 'embedded',
    composeDeps: async (params) => {
      const deps = await createDaemonRuntimeDeps(params);
      providers = deps.providerRuntimeIds;
      return deps;
    },
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  await runtime.close();
  expect(providers).toEqual([PROVIDER]);
  expect(fs.existsSync(path.join(records, 'setup.json'))).toBe(false);
  expect(JSON.parse(fs.readFileSync(path.join(records, 'bind.json'), 'utf8'))).toEqual({
    accountKey: null,
    input: {
      sessionId: hostedDevice.id,
      platform: 'android',
      expiresAt: new Date(hostedDevice.deadlineAt).toISOString(),
      token,
      data: { form: 'tv' },
    },
  });

  const disconnected = await runCliCapture(['disconnect', '--json'], { env });
  expect(disconnected.code, disconnected.stdout).toBeNull();
  expect(cloud.at(-1)?.method).toBe('DELETE');
  expect(fs.existsSync(attachmentFile)).toBe(false);
});

test.each([
  { keeps: true, credential: 'an earlier time', endsInMs: 30 * 60_000 },
  { keeps: false, credential: 'the booking deadline', endsInMs: undefined },
])(
  'with keepsIdleDevice $keeps and a credential until $credential, a booked lease ends on time',
  async ({ keeps, endsInMs }) => {
    const { env } = fixtureEnv(keeps);
    const location = locationOf(env);
    stubCloud();
    const connected = await runCliCapture(connect, { env });
    expect(connected.code, connected.stdout).toBeNull();
    const session = readRemoteConnectionState(location)!.cloudSession!;
    const expiresAt =
      endsInMs === undefined
        ? hostedDevice.deadlineAt
        : new Date(Date.now() + endsInMs).toISOString();
    const attachment = { ...pluginSession().attach, expiresAt };
    replacePluginAttachment(location, session.generation, attachment as never, 1);
    const attached = await bindCloudAttachment({
      location,
      session,
      host: createTestHostEnvironment({ env }),
      flags: { help: false, json: true, version: false },
    });
    const host = createTestHostEnvironment({
      env: {
        ...attached.host.env,
        AGENT_DEVICE_STATE_DIR: resolveDaemonPaths(attached.daemonStateDir).baseDir,
        AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
      },
    });
    const runtime = await startDaemonRuntime({
      host,
      bindAttachment: async (directory) => bindHostedDaemon(host, directory),
      ownership: 'embedded',
      composeDeps: createDaemonRuntimeDeps,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    try {
      const allocate = connected.calls.find(({ command }) => command === 'lease_allocate')!;
      const response = await postToDaemon(runtime, allocate);
      if (!response.ok) throw new Error(response.error.message);
      const lease = response.data?.lease as DeviceLease;
      expect(lease.expiresAt).toBe(
        // Without the declaration, this provider's lease gets the daemon's default idle window.
        keeps ? Date.parse(expiresAt) : lease.heartbeatAt + 60_000,
      );
    } finally {
      await runtime.close();
    }
  },
);

test('a bind refusal reaches the daemon start with the plugin code and reason', async () => {
  const { env } = fixtureEnv();
  const location = locationOf(env);
  stubCloud();
  expect((await runCliCapture(connect, { env })).code).toBeNull();
  const state = readRemoteConnectionState(location)!;
  const refused = { ...pluginSession().attach, data: { form: 'tv', reject: true } };
  replacePluginAttachment(location, state.cloudSession!.generation, refused as never, 1);
  const attached = await bindCloudAttachment({
    location,
    session: state.cloudSession!,
    host: createTestHostEnvironment({ env }),
    flags: { help: false, json: true, version: false },
  });
  const stateDir = resolveDaemonPaths(attached.daemonStateDir).baseDir;
  const host = createTestHostEnvironment({
    env: { ...attached.host.env, AGENT_DEVICE_STATE_DIR: stateDir },
  });

  await expect(
    startDaemonRuntime({
      host,
      bindAttachment: async (directory) => bindHostedDaemon(host, directory),
      ownership: 'embedded',
      composeDeps: createDaemonRuntimeDeps,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    }),
  ).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    details: { reason: 'cloud_attachment_token_rejected' },
  });
});

test('an attachment daemon outlives its credential and closes after the booking', async () => {
  const { env } = fixtureEnv();
  const location = locationOf(env);
  stubCloud();
  const connected = await runCliCapture(connect, { env });
  expect(connected.code).toBeNull();
  const { generation } = readRemoteConnectionState(location)!.cloudSession!;
  const deadline = Date.parse(hostedDevice.deadlineAt);
  const expiresAt = new Date(deadline - 1_800_000).toISOString();
  const attach = { ...pluginSession().attach, kind: 'plugin' as const, expiresAt };
  replacePluginAttachment(location, generation, attach, 1);
  const { host } = daemonHost(env, generation);
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  const runtime = await startDaemonRuntime({
    host,
    bindAttachment: async (directory) => {
      const binding = bindHostedDaemon(host, directory);
      expect(binding.endsAt).toBe(deadline);
      return binding;
    },
    ownership: 'embedded',
    composeDeps: createDaemonRuntimeDeps,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });

  // The credential expired, so the daemon refuses the request, but it is still open to answer it.
  vi.setSystemTime(deadline - 60_000);
  await vi.advanceTimersByTimeAsync(5_000);
  const allocate = connected.calls.find(({ command }) => command === 'lease_allocate')!;
  expect(await postToDaemon(runtime, allocate)).toMatchObject({
    error: { details: { reason: 'cloud_attachment_token_rejected' } },
  });

  vi.setSystemTime(deadline + 60_000);
  await vi.advanceTimersByTimeAsync(5_000);
  await runtime.closed;
});

test('a renewal that returns an earlier booking end saves it before the new daemon starts', async () => {
  const { env } = fixtureEnv();
  const location = locationOf(env);
  const deadline = Date.parse(hostedDevice.deadlineAt) - 1_800_000;
  const deadlineAt = new Date(deadline).toISOString();
  const renewed = pluginSession(renewedToken);
  renewed.attach.expiresAt = new Date(deadline - 600_000).toISOString();
  stubCloud([Response.json({ ...renewed, deadlineAt })]);
  expect((await runCliCapture(connect, { env })).code).toBeNull();
  const { generation } = readCloudConnection(location)!;
  const expired = { ...pluginSession().attach, kind: 'plugin' as const };
  expired.expiresAt = new Date(0).toISOString();
  replacePluginAttachment(location, generation, expired, 1);

  const { host, stateDir } = daemonHost(env, generation);
  const ends = new Set<number>();
  const reconnected = await runCliCapture(connect, {
    env,
    sendToDaemon: async (req) => {
      ends.add(bindHostedDaemon(host, stateDir).endsAt);
      return hostedReadinessReply(req) ?? { ok: true, data: {} };
    },
  });

  expect(reconnected.code, reconnected.stdout).toBeNull();
  expect([...ends]).toEqual([deadline]);
  expect(readCloudConnection(location)?.deadlineAt).toBe(deadlineAt);
});

test('a retry of an interrupted renewal never moves the saved booking end later', async () => {
  const { env } = fixtureEnv();
  const location = locationOf(env);
  const original = Date.parse(hostedDevice.deadlineAt);
  const answer = (end: number) => {
    const deadlineAt = new Date(end).toISOString();
    const session = pluginSession(renewedToken);
    return Response.json({
      ...session,
      deadlineAt,
      attach: { ...session.attach, expiresAt: deadlineAt },
    });
  };
  const earlier = original - 1_800_000;
  const cloud = stubCloud([answer(earlier), answer(original - 900_000)]);
  expect((await runCliCapture(connect, { env })).code).toBeNull();
  const { generation } = readCloudConnection(location)!;
  const expired = { ...pluginSession().attach, kind: 'plugin' as const };
  expired.expiresAt = new Date(0).toISOString();
  replacePluginAttachment(location, generation, expired, 1);

  // The renewal stops after it saved the earlier end, before it replaced the attachment.
  const rename = fs.renameSync;
  const interrupted = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === cloudAttachmentPath(location)) throw new Error('interrupted');
    rename(from, to);
  });
  expect((await runCliCapture(connect, { env })).code).toBe(1);
  interrupted.mockRestore();
  const saved = { deadlineAt: new Date(earlier).toISOString(), attachmentRefresh: { revision: 2 } };
  expect(readCloudConnection(location)).toMatchObject(saved);

  const retried = await runCliCapture(connect, { env });
  expect(JSON.parse(retried.stdout).error.details.reason).toBe('cloud_session_invalid');
  expect(cloud.filter(({ url }) => url.searchParams.get('attach') === '1')).toHaveLength(2);
  expect(savedAttachment(location)).toMatchObject({ revision: 1, attach: { token } });
  expect(readCloudConnection(location)).toMatchObject(saved);

  vi.useFakeTimers({ toFake: ['Date'], now: earlier + 1_000 });
  const ended = await runCliCapture(connect, { env });
  expect(JSON.parse(ended.stdout).error.details.reason).toBe('cloud_session_ended');
});

test('a rejected scoped credential renews once by booking id and the retry uses the new revision', async () => {
  const { env } = fixtureEnv();
  const location = locationOf(env);
  const cloud = stubCloud([Response.json(pluginSession(renewedToken))]);
  expect((await runCliCapture(connect, { env })).code).toBeNull();
  // A running attachment daemon: the renewal must stop it before the token rotates.
  writeHostedDaemonRegistration(location);
  const renewalsAtStop: number[] = [];
  stop.mockImplementation(async () => {
    renewalsAtStop.push(cloud.filter(({ url }) => url.searchParams.get('attach') === '1').length);
  });

  let rejected = false;
  const retried = await runCliCapture(connect, {
    env,
    sendToDaemon: async (req) => {
      if (req.command === 'settings' && !rejected) {
        rejected = true;
        return {
          ok: false,
          error: {
            code: 'COMMAND_FAILED',
            message: 'The scoped credential was rejected.',
            details: { reason: 'cloud_attachment_token_rejected' },
          },
        };
      }
      return hostedReadinessReply(req) ?? { ok: true, data: {} };
    },
  });

  expect(retried.code, retried.stdout).toBeNull();
  const reattach = cloud.filter(({ url }) => url.searchParams.get('attach') === '1');
  expect(reattach.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
    `GET /v1/sessions/${hostedDevice.id}`,
  ]);
  expect(cloud.filter(({ method }) => method === 'POST')).toHaveLength(1);
  expect(renewalsAtStop).toEqual([0]);
  expect(JSON.parse(fs.readFileSync(cloudAttachmentPath(location), 'utf8'))).toMatchObject({
    revision: 2,
    attach: { token: renewedToken },
  });
  expect(readCloudConnection(location)?.attachmentRefresh).toBeUndefined();
  expect(retried.stdout + retried.stderr).not.toContain(renewedToken);
});

test('identical error text without the typed reason never renews the credential', async () => {
  const { env } = fixtureEnv();
  const cloud = stubCloud();
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const retried = await runCliCapture(connect, {
    env,
    sendToDaemon: async (req) =>
      req.command === 'settings'
        ? {
            ok: false,
            error: { code: 'COMMAND_FAILED', message: 'cloud_attachment_token_rejected' },
          }
        : (hostedReadinessReply(req) ?? { ok: true, data: {} }),
  });

  expect(retried.code).toBe(1);
  expect(cloud.some(({ url }) => url.searchParams.get('attach') === '1')).toBe(false);
});

test('a reattach answer that the session ended reports cloud_session_ended and keeps the fence', async () => {
  const { env } = fixtureEnv();
  const location = locationOf(env);
  stubCloud([
    Response.json(
      { error: 'session_not_running', id: hostedDevice.id, state: 'settled' },
      { status: 409 },
    ),
  ]);
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const retried = await runCliCapture(connect, {
    env,
    sendToDaemon: async (req) =>
      req.command === 'settings'
        ? {
            ok: false,
            error: {
              code: 'COMMAND_FAILED',
              message: 'rejected',
              details: { reason: 'cloud_attachment_token_rejected' },
            },
          }
        : (hostedReadinessReply(req) ?? { ok: true, data: {} }),
  });

  expect(retried.code).toBe(1);
  expect(JSON.parse(retried.stdout).error.details.reason).toBe('cloud_session_ended');
  // The old credential is never trusted again: commands stay fenced until a renewal completes.
  expect(readCloudConnection(location)?.attachmentRefresh).toEqual({ revision: 2 });
  const command = await runCliCapture(['snapshot', '--json'], { env });
  expect(command.code).toBe(1);
  expect(command.calls).toEqual([]);
});

const tokenRejected = {
  ok: false as const,
  error: {
    code: 'COMMAND_FAILED',
    message: 'rejected',
    details: { reason: 'cloud_attachment_token_rejected' },
  },
};

function savedAttachment(location: ReturnType<typeof locationOf>) {
  return JSON.parse(fs.readFileSync(cloudAttachmentPath(location), 'utf8'));
}

test('a renewal keeps commands fenced until the readiness check passes on the new revision', async () => {
  const { env } = fixtureEnv();
  const location = locationOf(env);
  const cloud = stubCloud([Response.json(pluginSession(renewedToken))]);
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  // The probe fails again after the renewal: the replacement is saved but not verified.
  const failed = await runCliCapture(connect, {
    env,
    sendToDaemon: async (req) =>
      req.command === 'settings'
        ? tokenRejected
        : (hostedReadinessReply(req) ?? { ok: true, data: {} }),
  });

  expect(failed.code).toBe(1);
  expect(savedAttachment(location)).toMatchObject({ revision: 2, attach: { token: renewedToken } });
  expect(readCloudConnection(location)?.attachmentRefresh).toEqual({ revision: 2, issued: true });
  const command = await runCliCapture(['snapshot', '--json'], { env });
  expect(command.code).toBe(1);
  expect(command.calls).toEqual([]);

  // The next connect verifies the saved, still valid revision without another issuance.
  const verified = await runCliCapture(connect, { env });
  expect(verified.code, verified.stdout).toBeNull();
  expect(readCloudConnection(location)?.attachmentRefresh).toBeUndefined();
  expect(cloud.filter(({ url }) => url.searchParams.get('attach') === '1')).toHaveLength(1);
});

test.each([{ issued: true as const }, {}])(
  'a renewal interrupted after saving an already expired revision renews again in one connect (%o)',
  async (marker) => {
    const { env } = fixtureEnv();
    const location = locationOf(env);
    const third = 'fixture-scoped-credential-3';
    const cloud = stubCloud([Response.json(pluginSession(third))]);
    expect((await runCliCapture(connect, { env })).code).toBeNull();
    const record = readCloudConnection(location)!;
    const expired = { ...pluginSession(renewedToken).attach, expiresAt: new Date(0).toISOString() };
    replacePluginAttachment(location, record.generation, expired as never, 2);
    writeCloudConnection(location, { ...record, attachmentRefresh: { revision: 2, ...marker } });

    const recovered = await runCliCapture(connect, { env });

    expect(recovered.code, recovered.stdout).toBeNull();
    expect(cloud.filter(({ url }) => url.searchParams.get('attach') === '1')).toHaveLength(1);
    expect(savedAttachment(location)).toMatchObject({ revision: 3, attach: { token: third } });
    expect(readCloudConnection(location)?.attachmentRefresh).toBeUndefined();
  },
);

test('a renewal that names another device keeps the fence and reports the changed target', async () => {
  const { env } = fixtureEnv();
  const location = locationOf(env);
  const moved = pluginSession(renewedToken);
  moved.attach.data = { form: 'tv', device: 'another-device' } as never;
  stubCloud([Response.json(moved)]);
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const refused = await runCliCapture(connect, {
    env,
    sendToDaemon: async (req) =>
      req.command === 'settings'
        ? tokenRejected
        : (hostedReadinessReply(req) ?? { ok: true, data: {} }),
  });

  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error.details).toMatchObject({
    reason: 'target_mismatch',
    stage: 'renewal',
  });
  expect(savedAttachment(location)).toMatchObject({ revision: 1, attach: { token } });
  expect(readCloudConnection(location)?.attachmentRefresh).toEqual({ revision: 2 });
  const command = await runCliCapture(['snapshot', '--json'], { env });
  expect(command.code).toBe(1);
  expect(command.calls).toEqual([]);
});

test('a same-intent connect renews the lease the generation names, not a stale saved one', async () => {
  const { env } = fixtureEnv();
  const location = locationOf(env);
  stubCloud();
  expect((await runCliCapture(connect, { env })).code).toBeNull();
  const stale = readRemoteConnectionState(location)?.leaseId;
  writeCloudConnection(location, { ...readCloudConnection(location)!, hostedLeaseId: 'rotated' });

  // The attachment daemon admits only the lease id the record names.
  const retried = await runCliCapture(connect, {
    env,
    sendToDaemon: async (req) =>
      req.command.startsWith('lease_') && req.meta?.leaseId !== 'rotated'
        ? { ok: false, error: { code: 'UNAUTHORIZED', message: 'lease scope mismatch' } }
        : (hostedReadinessReply(req) ?? { ok: true, data: {} }),
  });

  expect(retried.code, retried.stdout).toBeNull();
  expect(stale).not.toBe('rotated');
  expect(readRemoteConnectionState(location)?.leaseId).toBe('rotated');
});

test('a same-intent connect after the booking deadline reports cloud_session_ended', async () => {
  const { env } = fixtureEnv();
  const location = locationOf(env);
  const cloud = stubCloud();
  expect((await runCliCapture(connect, { env })).code).toBeNull();
  // An earlier expiry cleanup may already have removed the private attachment.
  fs.rmSync(cloudAttachmentPath(location));
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(hostedDevice.deadlineAt) + 1);

  const ended = await runCliCapture(connect, { env });

  vi.restoreAllMocks();
  expect(ended.code).toBe(1);
  expect(JSON.parse(ended.stdout).error).toMatchObject({
    details: { reason: 'cloud_session_ended' },
    hint: expect.stringMatching(/disconnect.*book a new session/),
  });
  expect(cloud.filter(({ method }) => method === 'POST')).toHaveLength(1);
});

test.each([
  ['a package the client did not offer', PACKAGE, 'cloud_plugin_required'],
  ['a package name that is not canonical', '../evil', undefined],
])(
  'an explicit offering refused for %s books nothing and names only a valid package',
  async (_name, requiredPackage, reason) => {
    const env = { ...cloudEnv(), AGENT_DEVICE_HOME: mkdtempForTestSync('hosted-plugin-empty-') };
    stubFetchWithReceipts(async () =>
      Response.json({ error: 'cloud_plugin_required', requiredPackage }, { status: 422 }),
    );

    const result = await runCliCapture([...connect, '--vendor', 'fixture-offering'], { env });

    expect(result.code).toBe(1);
    const { details } = JSON.parse(result.stdout).error;
    expect(details.reason).toBe(reason);
    expect(details.package).toBe(reason ? requiredPackage : undefined);
    expect(result.stdout).not.toContain('../evil');
  },
);

test('disconnect ends the booking after the plugin is uninstalled', async () => {
  const { env } = fixtureEnv();
  const location = locationOf(env);
  const cloud = stubCloud();
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const disconnected = await runCliCapture(['disconnect', '--json'], {
    env: withoutPlugin(env),
  });

  expect(disconnected.code, disconnected.stdout).toBeNull();
  expect(cloud.at(-1)?.method).toBe('DELETE');
  expect(fs.existsSync(cloudAttachmentPath(location))).toBe(false);
});

test('another identity is refused before the saved plugin is resolved', async () => {
  const { env } = fixtureEnv();
  stubCloud();
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const foreign = { ...withoutPlugin(env), AGENT_DEVICE_CLOUD_API_KEY: 'another-account-key' };
  const command = await runCliCapture(['snapshot', '--json'], { env: foreign });

  expect(command.code).toBe(1);
  expect(JSON.parse(command.stdout).error.details.reason).toBe(
    'cloud_connection_credential_mismatch',
  );
  expect(command.stdout + command.stderr).not.toContain(PACKAGE);
  expect(command.calls).toEqual([]);
});

test('a command refuses an uninstalled plugin with cloud_plugin_required and sends nothing', async () => {
  const { env } = fixtureEnv();
  stubCloud();
  expect((await runCliCapture(connect, { env })).code).toBeNull();

  const command = await runCliCapture(['snapshot', '--json'], { env: withoutPlugin(env) });

  expect(command.code).toBe(1);
  expect(JSON.parse(command.stdout).error.details).toMatchObject({
    reason: 'cloud_plugin_required',
    package: PACKAGE,
  });
  expect(command.calls).toEqual([]);
});
