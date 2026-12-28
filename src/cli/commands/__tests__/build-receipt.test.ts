import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import * as output from '../../../commands/output/json.ts';
import { acquireProcessLock } from '@agent-device/host-kit/file';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import { readVersion } from '@agent-device/host-kit/version';
import { runCliCapture, type CapturedDaemonRequest } from '../../../__tests__/cli-capture.ts';
import {
  cloudEnv,
  connectArgs,
  hostedDevice,
  locationOf,
  postKey,
  withoutAccountReadiness,
} from '../../../__tests__/cli-cloud-session.fixtures.ts';
import { seedConnectionState } from '../../../__tests__/remote-connection.fixtures.ts';
import {
  readCloudConnection,
  writeCloudConnection,
} from '../../connection/cloud-connection-record.ts';
import { readCliSession, resolveCliSessionPath, writeCliSession } from '../../auth-session.ts';
import { buildReceipt } from '../../connection/build-receipt.ts';
import * as source from '../build-source.ts';
import { sendBuild } from '../build.ts';
import {
  approval,
  approvalArgs,
  artifact,
  device,
  fakeBuilder,
  fakeLease,
  id,
} from './build.fixtures.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const args = [
  ...approvalArgs.slice(0, approvalArgs.indexOf('--session')),
  '--scheme',
  'private',
  '--configuration',
  'debug',
  '--json',
];
const sim = { ...device, id: 'HOSTED-SIM-1' };
async function simulator({ command, positionals }: CapturedDaemonRequest) {
  const ok = (data: Record<string, unknown>) => ({ ok: true as const, data });
  if (command === 'capabilities')
    return ok({ device: sim, availableCommands: ['install', 'open', 'snapshot'] });
  if (command === 'install')
    return ok({ platform: 'ios', app: id, appPath: positionals?.at(-1), bundleId: id });
  if (command === 'open')
    return ok({ ...sim, device: sim.name, appBundleId: id, snapshot: { nodes: [] } });
  throw new Error(command);
}

function fixture(outcome = 'succeeded') {
  return fakeBuilder(async ({ outDir }, ctx) => {
    ctx.started({ id: 'private-job-id' });
    ctx.stage?.('compiling');
    if (outcome === 'cancelled') process.listeners('SIGINT').at(-1)!('SIGINT');
    ctx.ended();
    if (outcome !== 'succeeded') throw new Error('private compiler message');
    return artifact(outDir);
  });
}

async function booking(
  outcome?: string,
  receive?: (init: RequestInit) => Promise<Response>,
  mode?: 'disabled' | 'login',
) {
  const host = fixture(outcome);
  const cloud = cloudEnv();
  const env = {
    ...host.env,
    ...cloud,
    AGENT_DEVICE_CLOUD_API_KEY: mode === 'login' ? undefined : cloud.AGENT_DEVICE_CLOUD_API_KEY,
    AGENT_DEVICE_NO_CLOUD_RECEIPTS: mode === 'disabled' ? '1' : undefined,
  };
  if (mode === 'login')
    writeCliSession({
      stateDir: env.AGENT_DEVICE_STATE_DIR,
      session: {
        version: 2,
        id: 'login',
        accountId: 'fixture-account',
        cloudBaseUrl: env.AGENT_DEVICE_CLOUD_BASE_URL,
        refreshCredential: 'fixture-before',
        createdAt: new Date().toISOString(),
      },
    });
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith('/cli-session/refresh'))
      return Response.json({ accessToken: 'login-access-token' });
    if (url.pathname === '/v1/sessions') return Response.json(hostedDevice, { status: 201 });
    if (url.pathname.endsWith('/build-receipts') && receive) return receive(init);
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', withoutAccountReadiness(fetch));
  const options = { cwd: host.cwd, env };
  const connected = await runCliCapture(connectArgs, options);
  expect(connected.code, connected.stdout).toBeNull();
  return { fetch, options: { ...options, sendToDaemon: simulator } };
}

test.each(['succeeded', 'failed', 'cancelled'])(
  'reports only the %s build facts on the original booking',
  async (outcome) => {
    const { fetch, options } = await booking(outcome);
    const printed = vi.spyOn(output, 'printJson');
    const result = await runCliCapture(args, options);
    const { data, error } = JSON.parse(result.stdout);
    if (outcome === 'succeeded') expect(data?.stage, result.stdout).toBe('opened');
    else
      expect(error?.details?.reason, result.stdout).toBe(
        outcome === 'failed' ? 'build_run_failed' : 'build_canceled',
      );
    expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual([
      '/v1/sessions',
      '/v1/sessions/' + hostedDevice.id + '/readiness',
      '/v1/sessions/' + hostedDevice.id + '/build-receipts',
    ]);
    expect(printed.mock.invocationCallOrder[0]).toBeLessThan(fetch.mock.invocationCallOrder[2]!);
    const [url, init] = fetch.mock.calls[2]!;
    expect(url.origin).toBe(options.env.AGENT_DEVICE_CLOUD_BASE_URL);
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer cloud-api-test-key');
    expect(postKey(init)).toBe(postKey(fetch.mock.calls[0]![1]));
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      attemptId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      builder: 'other',
      platform: 'ios',
      configuration: 'debug',
      outcome,
      ...(outcome === 'succeeded' ? {} : { failedStage: 'compiling' }),
      ...(outcome === 'failed' ? { reason: 'build_run_failed' } : {}),
      elapsedMs: expect.any(Number),
      timings: (data ?? error.details).timings.filter(({ ms }: { ms: number }) => ms > 0),
      cliVersion: readVersion(),
    });
    expect(body.elapsedMs).toBeGreaterThan(0);
  },
);

test.each(['rotated', 'expired', 'unavailable'])(
  'settles a %s login before building without refreshing at exit',
  async (mode) => {
    const { fetch, options } = await booking('succeeded', undefined, 'login');
    const stateDir = options.env.AGENT_DEVICE_STATE_DIR;
    const now = Date.now();
    fetch.mockClear().mockImplementation(async (url) => {
      if (!url.pathname.endsWith('/cli-session/refresh'))
        return new Response(null, { status: 204 });
      if (mode === 'unavailable') throw new Error('receipt login failed');
      if (mode === 'rotated') await new Promise((resolve) => setTimeout(resolve, 1100));
      return Response.json({
        accessToken: 'receipt-access',
        refreshCredential: 'fixture-after',
        expiresAt: new Date(now + 60_000).toISOString(),
      });
    });
    const result = await runCliCapture(args, {
      ...options,
      sendToDaemon: async (request) => {
        if (request.command === 'capabilities') {
          if (mode !== 'unavailable')
            expect(readCliSession({ stateDir })?.refreshCredential).toBe('fixture-after');
          if (mode === 'expired') vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
        }
        return simulator(request);
      },
    });
    expect(result.code, result.stdout).toBeNull();
    expect(result.stderr).not.toContain('receipt login failed');
    expect(fetch.mock.calls.map(([url]) => url.pathname.split('/').at(-1))).toEqual(
      mode === 'rotated' ? ['refresh', 'build-receipts'] : ['refresh'],
    );
    if (mode === 'rotated') {
      expect(readCliSession({ stateDir })?.refreshCredential).toBe('fixture-after');
      expect(new Headers(fetch.mock.calls[1]![1].headers).get('authorization')).toBe(
        'Bearer receipt-access',
      );
    }
  },
);

test.each(['busy login', 'expiring booking'])('stages without a receipt for a %s', async (mode) => {
  const { fetch, options } = await booking('succeeded', undefined, 'login');
  fetch.mockClear();
  const staged = vi.spyOn(source, 'withBuildSource');
  const location = locationOf(options.env);
  const owner = readCurrentOwnerIdentity();
  const release =
    mode === 'busy login'
      ? await acquireProcessLock({
          lockDirPath: `${resolveCliSessionPath(location.stateDir)}.lock`,
          owner: { pid: owner.pid, startTime: owner.startTime, acquiredAtMs: Date.now() },
          description: 'concurrent login',
        })
      : undefined;
  if (!release)
    writeCloudConnection(location, {
      ...readCloudConnection(location)!,
      deadlineAt: new Date(Date.now() + 14_000).toISOString(),
    });
  try {
    const result = await runCliCapture(args, options);
    expect(result.code, result.stdout).toBeNull();
    expect(staged).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await release?.();
  }
});

test('a cancel during login saves the rotation and skips staging', async () => {
  const { fetch, options } = await booking('succeeded', undefined, 'login');
  const staged = vi.spyOn(source, 'withBuildSource');
  fetch.mockClear().mockImplementationOnce(async () => {
    process.listeners('SIGINT').at(-1)!('SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    return Response.json({ accessToken: 'receipt-access', refreshCredential: 'fixture-after' });
  });
  const result = await runCliCapture(args, options);
  expect(readCliSession({ stateDir: options.env.AGENT_DEVICE_STATE_DIR })?.refreshCredential).toBe(
    'fixture-after',
  );
  expect(staged).not.toHaveBeenCalled();
  expect(JSON.parse(result.stdout).error.details).toMatchObject({
    reason: 'build_canceled',
    job: { state: 'not-started' },
    timings: [],
  });
  const receipt = JSON.parse(String(fetch.mock.calls[1]![1].body));
  expect(receipt).toMatchObject({ outcome: 'cancelled', timings: [] });
  expect(receipt).not.toHaveProperty('failedStage');
});

test('the lease renews while receipt access is pending', async () => {
  const { client, leaseId, beats } = fakeLease('staging');
  const host = fixture();
  vi.useFakeTimers({ now: 0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    await expect(
      sendBuild(host, { ...approval, leaseId }, client, {
        prepareBuildReceipt: async () => {
          await vi.advanceTimersByTimeAsync(500);
          expect(beats).toEqual([0]);
          process.listeners('SIGINT').at(-1)!('SIGINT');
          return undefined;
        },
      }),
    ).rejects.toMatchObject({ details: { reason: 'build_canceled' } });
  } finally {
    vi.useRealTimers();
  }
});

test('a failed login write is silent during receipt preparation', async () => {
  const { fetch, options } = await booking('succeeded', undefined, 'login');
  const stateDir = options.env.AGENT_DEVICE_STATE_DIR;
  const rename = fs.renameSync;
  const write = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === resolveCliSessionPath(stateDir)) throw new Error('read-only login');
    rename(from, to);
  });
  fetch.mockResolvedValueOnce(
    Response.json({ accessToken: 'receipt-access', refreshCredential: 'fixture-after' }),
  );
  const result = await runCliCapture(args, options);
  expect(write).toHaveBeenCalledWith(expect.anything(), resolveCliSessionPath(stateDir));
  expect(readCliSession({ stateDir })?.refreshCredential).toBe('fixture-before');
  expect(result.code, result.stdout).toBeNull();
  expect(result.stderr).not.toContain('could not be saved');
});

test('reports the staging reason without the missing path', async () => {
  const { fetch, options } = await booking();
  const result = await runCliCapture([...args, '--send-file', 'private.missing'], options);
  const body = String(fetch.mock.calls.at(-1)![1].body);
  expect(result.code).toBe(1);
  expect(JSON.parse(body)).toMatchObject({
    outcome: 'failed',
    failedStage: 'staging',
    reason: 'build_invalid_path',
  });
  expect(body).not.toContain('private.missing');
});

test.each([
  ['0.22.13-com.acme.App', '0.22.13'],
  ['1.2.3-rc.2-private', '1.2.3'],
  ['1.2.3-nightly-0-22.20261224.502', '1.2.3-nightly-0-22.20261224.502'],
  ['1.2.3-build.4+local', '1.2.3-build.4'],
])('keeps only public version tags in %s', (version, expected) => {
  const receipt = buildReceipt({
    builder: 'limrun',
    builderVersion: version,
    cliVersion: version,
    platform: 'ios',
    outcome: 'succeeded',
    elapsedMs: 1,
    timings: [],
  });
  expect(receipt).toMatchObject({ builderVersion: expected, cliVersion: expected });
});

test('omits empty fields, zero timings and version metadata', () => {
  expect(
    buildReceipt({
      builder: 'limrun',
      builderVersion: '0.22.13+private',
      platform: 'ios',
      outcome: 'succeeded',
      elapsedMs: 0,
      timings: [{ stage: 'compiling', ms: 0 }],
      cliVersion: '0.22.13-dev+private',
    }),
  ).toEqual({
    attemptId: expect.any(String),
    builder: 'limrun',
    builderVersion: '0.22.13',
    platform: 'ios',
    outcome: 'succeeded',
    elapsedMs: 1,
    timings: [],
    cliVersion: '0.22.13-dev',
  });
});

test.each(['slow', 'refused', 'offline'])(
  'a %s service cannot change the result or trigger a retry',
  async (mode) => {
    const receive = vi.fn(async () => {
      if (mode === 'slow') return new Promise<Response>(() => {});
      if (mode === 'offline') throw new Error('receipt failed');
      return new Response('receipt failed', { status: 422 });
    });
    const { options } = await booking('succeeded', receive);
    const result = await runCliCapture(args, options);
    expect(result.code, result.stdout).toBeNull();
    expect(JSON.parse(result.stdout).data.stage).toBe('opened');
    expect(result.stderr).not.toContain('receipt failed');
    expect(receive).toHaveBeenCalledTimes(1);
  },
);

test('the switch suppresses readiness and build receipts and saves no retry', async () => {
  const { fetch, options } = await booking('succeeded', undefined, 'disabled');
  expect(readCloudConnection(locationOf(options.env))?.receipt).toBeUndefined();
  const result = await runCliCapture(args, options);
  expect(result.code, result.stdout).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('a replaced booking cannot receive the previous build receipt', async () => {
  const { fetch, options } = await booking();
  const location = locationOf(options.env);
  const record = readCloudConnection(location)!;
  fetch.mockClear();
  const result = await runCliCapture(args, {
    ...options,
    sendToDaemon: async (request) => {
      const reply = await simulator(request);
      if (request.command === 'open')
        writeCloudConnection(location, { ...record, generation: crypto.randomUUID() });
      return reply;
    },
  });
  expect(result.code, result.stdout).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

test('a preview for a named builder on a saved cloud session stays offline', async () => {
  const { fetch, options } = await booking();
  fetch.mockClear();
  const result = await runCliCapture(['build', '--builder', 'fake', '--json'], options);
  expect(result.code, result.stdout).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

test.each(['no device', 'local', 'direct'])('a build with %s sends no receipt', async (mode) => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const { cwd, env } = fixture();
  const cloud = cloudEnv();
  if (mode === 'direct') {
    const remoteConfigPath = path.join(cwd, '.git', 'vendor.json');
    fs.writeFileSync(remoteConfigPath, JSON.stringify({ daemonBaseUrl: 'https://daemon.example' }));
    seedConnectionState({
      stateDir: cloud.AGENT_DEVICE_STATE_DIR,
      state: {
        session: cloud.AGENT_DEVICE_SESSION,
        remoteConfigPath,
        tenant: 'demo',
        runId: 'test',
        leaseProvider: 'limrun',
        platform: 'ios',
      },
    });
  }
  const result = await runCliCapture(args, {
    cwd,
    env: {
      ...env,
      ...cloud,
      AGENT_DEVICE_SESSION: mode === 'direct' ? cloud.AGENT_DEVICE_SESSION : undefined,
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: mode === 'direct' ? 'fixture-key' : undefined,
    },
    sendToDaemon:
      mode === 'no device'
        ? async ({ command }) =>
            command === 'devices'
              ? { ok: true, data: { devices: [] } }
              : { ok: false, error: { code: 'DEVICE_NOT_FOUND', message: 'no device' } }
        : simulator,
  });
  expect(result.code, result.stdout).toBeNull();
  const { data } = JSON.parse(result.stdout);
  if (mode === 'no device' && data.artifactPath)
    fs.rmSync(path.dirname(data.artifactPath), { recursive: true, force: true });
  expect(data.stage).toBe(mode === 'no device' ? 'built' : 'opened');
  expect(fetch).not.toHaveBeenCalled();
});
