import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mkdtempForTestSync, selectPlugin } from '@agent-device/test-kit';
import type { DaemonResponse } from '@agent-device/daemon-client';
import { writeCloudConnection } from '../cli/connection/cloud-connection-record.ts';
import { hostedReadinessReply, runCliCapture, type CapturedDaemonRequest } from './cli-capture.ts';
import {
  cloudEnv,
  connectArgs,
  hostedDevice,
  locationOf,
  proxyFrontDevice,
  withLeaseAllocation,
} from './cli-cloud-session.fixtures.ts';

const PLUGIN = '@fixture-vendor/hosted-device';

/** A fictitious provider package that drives a hosted attachment. */
function installFixturePlugin(home: string): void {
  selectPlugin(
    home,
    PLUGIN,
    `const runtime = () => ({
      runtime: { provider: "fixture-cloud", ownsDevice: () => false, getInteractor: () => undefined,
        deviceInventoryProvider: async () => [], leaseLifecycle: {}, shutdown: async () => {} },
      platformModule: { owner: { kind: 'provider-runtime', provider: "fixture-cloud", instance: 'fixture' },
        loadRuntime: async () => { throw new Error('lazy'); } },
    });
    export default () => ({
      apiVersion: 3,
      contributes: [{
        kind: 'provider',
        provider: "fixture-cloud",
        credentials: { variables: ['FIXTURE_ACCOUNT_KEY'] },
        hostedAttachment: {
          inspect: () => ({ target: 'mobile', assignment: 'fixture-device' }),
          bind: async () => runtime(),
        },
        setup: async () => runtime(),
      }],
    });`,
  );
}

/** The fake monotonic clock: only the cloud API and the hosted daemon advance it. */
let clock = 0;

beforeEach(() => {
  clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const CREATE_MS = 700;
const LEASE_MS = 300;
const DEVICES_MS = 40;
const SETTINGS_MS = 120;
const RECEIPT_MS = 90;

/** A cloud API that answers the create with `session` after `CREATE_MS` on the fake clock. */
function stubTimedCloudApi(session: Record<string, unknown>) {
  const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
    if (init.method === 'POST' && url.pathname.endsWith('/readiness')) {
      clock += RECEIPT_MS;
      return new Response(null, { status: 204 });
    }
    if (init.method === 'POST') {
      clock += CREATE_MS;
      return Response.json(session, { status: 201 });
    }
    if (init.method === 'GET') return Response.json({ id: session.id, state: 'running' });
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const STAGE_COST: Partial<Record<string, number>> = {
  lease_allocate: LEASE_MS,
  devices: DEVICES_MS,
  settings: SETTINGS_MS,
};

/** Advances the fake clock by the cost of each hosted daemon request it forwards. */
function timed(inner: (req: CapturedDaemonRequest) => Promise<DaemonResponse> | DaemonResponse) {
  return async (req: CapturedDaemonRequest) => {
    clock += STAGE_COST[req.command] ?? 0;
    return await inner(req);
  };
}

const readiness = (req: CapturedDaemonRequest) =>
  hostedReadinessReply(req) ?? { ok: true, data: {} };

function timingsOf(stdout: string) {
  const parsed = JSON.parse(stdout);
  expect(parsed.success, stdout).toBe(true);
  return parsed.data.timings as Array<{ stage: string; ms: number }>;
}

test('a remote daemon connect reports each stage it ran and no lease', async () => {
  const env = cloudEnv();
  stubTimedCloudApi(hostedDevice);

  const result = await runCliCapture(connectArgs, timed(readiness), { env });

  expect(timingsOf(result.stdout)).toEqual([
    { stage: 'auth', ms: 0 },
    { stage: 'lock', ms: 0 },
    { stage: 'plugins', ms: 0 },
    { stage: 'create', ms: CREATE_MS },
    { stage: 'attach', ms: 0 },
    { stage: 'probe', ms: DEVICES_MS + SETTINGS_MS },
    { stage: 'commit', ms: 0 },
  ]);
});

test('a proxy front connect reports the lease apart from the readiness probe', async () => {
  const env = cloudEnv();
  stubTimedCloudApi(proxyFrontDevice);

  const result = await runCliCapture(
    [...connectArgs, '--vendor', 'provider-a'],
    timed(withLeaseAllocation()),
    { env },
  );

  const timings = timingsOf(result.stdout);
  expect(timings.map(({ stage }) => stage)).toEqual([
    'auth',
    'lock',
    'plugins',
    'create',
    'attach',
    'lease',
    'probe',
    'commit',
  ]);
  expect(timings).toContainEqual({ stage: 'lease', ms: LEASE_MS });
  expect(timings).toContainEqual({ stage: 'probe', ms: SETTINGS_MS });
});

test('a plugin connect reports the lease its attachment daemon takes', async () => {
  const home = mkdtempForTestSync('hosted-timings-home-');
  installFixturePlugin(home);
  const env = { ...cloudEnv(), AGENT_DEVICE_HOME: home };
  stubTimedCloudApi({
    ...hostedDevice,
    vendor: 'provider-b',
    transport: 'plugin',
    platform: 'android',
    attach: {
      kind: 'plugin',
      plugin: PLUGIN,
      token: 'fixture-scoped-credential',
      expiresAt: hostedDevice.deadlineAt,
      proxyPath: `/v1/sessions/${hostedDevice.id}/fixture`,
      data: { form: 'mobile' },
    },
  });

  const result = await runCliCapture(
    ['connect', 'cloud', '--platform', 'android', '--vendor', 'provider-b', '--json'],
    timed(readiness),
    { env },
  );

  const timings = timingsOf(result.stdout);
  expect(timings.map(({ stage }) => stage)).toEqual([
    'auth',
    'lock',
    'plugins',
    'create',
    'attach',
    'lease',
    'probe',
    'commit',
  ]);
  expect(timings).toContainEqual({ stage: 'lease', ms: LEASE_MS });
});

test('an identical retry reports the read of its committed device without a create or commit', async () => {
  const env = cloudEnv();
  stubTimedCloudApi(hostedDevice);
  expect((await runCliCapture(connectArgs, timed(readiness), { env })).code).toBeNull();
  clock = 0;

  const retried = await runCliCapture(connectArgs, timed(readiness), { env });

  expect(timingsOf(retried.stdout)).toEqual([
    { stage: 'auth', ms: 0 },
    { stage: 'lock', ms: 0 },
    { stage: 'plugins', ms: 0 },
    { stage: 'attach', ms: 0 },
    { stage: 'probe', ms: DEVICES_MS + SETTINGS_MS },
  ]);
});

test('a connect that first ends an interrupted generation reports the cleanup', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  writeCloudConnection(location, {
    session: location.session,
    generation: 'interrupted-generation',
    phase: 'pending',
    origin: 'https://cloud.example',
    fingerprint: 'f',
  });
  stubTimedCloudApi(hostedDevice);

  const result = await runCliCapture(connectArgs, timed(readiness), { env });

  expect(timingsOf(result.stdout).map(({ stage }) => stage)).toEqual([
    'auth',
    'lock',
    'cleanup',
    'plugins',
    'create',
    'attach',
    'probe',
    'commit',
  ]);
});

test('verbose human output lists the stage timings and plain output does not', async () => {
  const human = ['connect', 'cloud', '--platform', 'ios'];
  stubTimedCloudApi(hostedDevice);
  const plain = await runCliCapture(human, timed(readiness), { env: cloudEnv() });
  expect(plain.code, plain.stdout).toBeNull();
  expect(plain.stdout).not.toMatch(/Timings:/);

  const verbose = await runCliCapture([...human, '--verbose'], timed(readiness), {
    env: cloudEnv(),
  });
  expect(verbose.code, verbose.stdout).toBeNull();
  expect(verbose.stdout).toMatch(
    `Timings: auth 0ms, lock 0ms, plugins 0ms, create ${CREATE_MS}ms, attach 0ms, probe ${DEVICES_MS + SETTINGS_MS}ms, commit 0ms`,
  );
});

test('the debug log adds the receipt that follows the result', async () => {
  stubTimedCloudApi(hostedDevice);

  const result = await runCliCapture([...connectArgs, '--debug'], timed(readiness), {
    env: cloudEnv(),
  });

  const line = result.stderr.split('\n').find((entry) => entry.includes('hosted_connect_timings'));
  expect(line, result.stderr).toBeDefined();
  expect(JSON.parse(line!.slice(line!.indexOf('{'))).data.timings).toContainEqual({
    stage: 'receipt',
    ms: RECEIPT_MS,
  });
});
