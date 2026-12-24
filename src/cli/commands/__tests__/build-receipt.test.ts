import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import * as output from '../../../commands/output/json.ts';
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
import { buildReceipt } from '../../connection/build-receipt.ts';
import { approvalArgs, artifact, device, fakeBuilder, id } from './build.fixtures.ts';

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
  disabled = false,
) {
  const host = fixture(outcome);
  const env = {
    ...host.env,
    ...cloudEnv(),
    AGENT_DEVICE_NO_CLOUD_RECEIPTS: disabled ? '1' : undefined,
  };
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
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
    const receive = vi.fn(async (init: RequestInit) => {
      if (mode === 'slow')
        await new Promise((resolve) =>
          init.signal?.addEventListener('abort', resolve, { once: true }),
        );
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
  const { fetch, options } = await booking('succeeded', undefined, true);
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

test('a preview on a saved cloud session stays offline', async () => {
  const { fetch, options } = await booking();
  fetch.mockClear();
  const result = await runCliCapture(['build', '--json'], options);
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
