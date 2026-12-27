import { startConnectTimings } from '../cli/connection/connect-timings.ts';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mkdtempForTestSync, selectPlugin } from '@agent-device/test-kit';
import type { DaemonResponse } from '@agent-device/daemon-client';
import {
  withConnectionLock,
  writeCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { hostedReadinessReply, runCliCapture, type CapturedDaemonRequest } from './cli-capture.ts';
import {
  cloudEnv,
  connectArgs,
  hostedDevice,
  locationOf,
  proxyFrontDevice,
  withLeaseAllocation,
  withoutAccountReadiness,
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

test('only the receipt includes a running stage, without closing it', () => {
  const timings = startConnectTimings();
  const end = timings.begin('commit');
  clock += 12;
  expect(timings.entries()).toEqual([]);
  expect(timings.receiptTimings()).toEqual([{ stage: 'commit', ms: 12 }]);
  clock += 5;
  end();
  expect(timings.entries()).toEqual([{ stage: 'commit', ms: 17 }]);
});

const CREATE_MS = 700;
const LEASE_MS = 300;
const DEVICES_MS = 40;
const SETTINGS_MS = 120;
const RECEIPT_MS = 90;
const REATTACH_MS = 250;

/**
 * A cloud API that answers the create with `session` after `CREATE_MS` on the fake clock, and a
 * reattach with `reattach` after `REATTACH_MS`.
 */
function stubTimedCloudApi(session: Record<string, unknown>, reattach?: Record<string, unknown>) {
  const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
    if (init.method === 'POST' && url.pathname.endsWith('/readiness')) {
      clock += RECEIPT_MS;
      return new Response(null, { status: 204 });
    }
    if (init.method === 'POST') {
      clock += CREATE_MS;
      return Response.json(session, { status: 201 });
    }
    if (init.method === 'GET' && reattach && url.searchParams.get('attach') === '1') {
      clock += REATTACH_MS;
      return Response.json(reattach);
    }
    if (init.method === 'GET') return Response.json({ id: session.id, state: 'running' });
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', withoutAccountReadiness(fetchMock));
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

test('the readiness receipt carries the stages that ran before it', async () => {
  const env = cloudEnv();
  const fetchMock = stubTimedCloudApi(hostedDevice);

  const result = await runCliCapture(connectArgs, timed(readiness), { env });

  const receipts = fetchMock.mock.calls
    .filter(([url]) => url.pathname.endsWith('/readiness'))
    .map(([, init]) => JSON.parse(String(init.body)));
  expect(receipts).toHaveLength(1);
  // The receipt cannot time itself, so it reports the same stages as the result. It is built while
  // commit still runs, so its commit can only be lower; this fake clock does not advance in commit.
  const output = timingsOf(result.stdout);
  const outputCommit = output.find((t: { stage: string }) => t.stage === 'commit');
  const receiptCommit = receipts[0].timings.find((t: { stage: string }) => t.stage === 'commit');
  expect(receipts[0].timings.filter((t: { stage: string }) => t.stage !== 'commit')).toEqual(
    output.filter((t: { stage: string }) => t.stage !== 'commit'),
  );
  expect(receiptCommit.ms).toBeLessThanOrEqual(outputCommit!.ms);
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

function pluginSession(token: string) {
  return {
    ...hostedDevice,
    vendor: 'provider-b',
    transport: 'plugin',
    platform: 'android',
    attach: {
      kind: 'plugin',
      plugin: PLUGIN,
      token,
      expiresAt: hostedDevice.deadlineAt,
      data: { form: 'mobile' },
    },
  };
}

function pluginEnv() {
  const home = mkdtempForTestSync('hosted-timings-home-');
  installFixturePlugin(home);
  return { ...cloudEnv(), AGENT_DEVICE_HOME: home };
}

const connectPlugin = ['connect', 'cloud', '--platform', 'android', '--vendor', 'provider-b'];

test('a plugin connect reports the lease its attachment daemon takes', async () => {
  const env = pluginEnv();
  stubTimedCloudApi(pluginSession('fixture-scoped-credential'));

  const result = await runCliCapture([...connectPlugin, '--json'], timed(readiness), { env });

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

  expect(loggedTimings(result.stderr)).toContainEqual({
    stage: 'receipt',
    ms: RECEIPT_MS,
  });
});

test('a renewal during the probe follows the first probe, and the repeated probe adds to its entry', async () => {
  const env = pluginEnv();
  stubTimedCloudApi(
    pluginSession('fixture-scoped-credential-1'),
    pluginSession('fixture-scoped-credential-2'),
  );
  expect(
    (await runCliCapture([...connectPlugin, '--json'], timed(readiness), { env })).code,
  ).toBeNull();
  clock = 0;
  let rejected = false;

  const retried = await runCliCapture(
    [...connectPlugin, '--json'],
    timed((req) => {
      if (req.command !== 'settings' || rejected) return readiness(req);
      rejected = true;
      return {
        ok: false,
        error: {
          code: 'COMMAND_FAILED',
          message: 'The scoped credential was rejected.',
          details: { reason: 'cloud_attachment_token_rejected' },
        },
      };
    }),
    { env },
  );

  const timings = timingsOf(retried.stdout);
  expect(timings.map(({ stage }) => stage)).toEqual([
    'auth',
    'lock',
    'plugins',
    'attach',
    'lease',
    'probe',
    'renewal',
  ]);
  expect(timings).toContainEqual({ stage: 'probe', ms: 2 * SETTINGS_MS });
  expect(timings).toContainEqual({ stage: 'renewal', ms: REATTACH_MS });
});

/** The stages that `--debug` logs once the connect settles. */
function loggedTimings(stderr: string) {
  const line = stderr.split('\n').find((entry) => entry.includes('hosted_connect_timings'));
  expect(line, stderr).toBeDefined();
  return JSON.parse(line!.slice(line!.indexOf('{'))).data.timings as Array<{
    stage: string;
    ms: number;
  }>;
}

test('a connect without a credential still logs its sign-in stage', async () => {
  const { AGENT_DEVICE_CLOUD_API_KEY: _key, ...env } = cloudEnv();

  const result = await runCliCapture([...connectArgs, '--no-login', '--debug'], timed(readiness), {
    env: { ...env, AGENT_DEVICE_CLOUD_API_KEY: undefined },
  });

  expect(result.code).toBe(1);
  expect(loggedTimings(result.stderr)).toEqual([{ stage: 'auth', ms: 0 }]);
});

test('a connect refused at a held lock still logs the lock wait', async () => {
  const env = cloudEnv();
  const location = locationOf(env);
  stubTimedCloudApi(hostedDevice);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let acquired!: () => void;
  const holding = new Promise<void>((resolve) => (acquired = resolve));
  const holder = withConnectionLock(location.stateDir, location.session, async () => {
    acquired();
    await held;
  });
  await holding;

  const result = await runCliCapture([...connectArgs, '--debug'], timed(readiness), { env });
  release();
  await holder;

  expect(result.code).toBe(1);
  expect(loggedTimings(result.stderr).map(({ stage }) => stage)).toEqual(['auth', 'lock']);
});

test('a failed connect logs the rollback as cleanup', async () => {
  stubTimedCloudApi(hostedDevice);

  const result = await runCliCapture(
    [...connectArgs, '--debug'],
    timed((req) =>
      req.command === 'settings' ? { ok: true, data: { setting: 'text-size' } } : readiness(req),
    ),
    { env: cloudEnv() },
  );

  expect(result.code).toBe(1);
  expect(loggedTimings(result.stderr).map(({ stage }) => stage)).toEqual([
    'auth',
    'lock',
    'plugins',
    'create',
    'attach',
    'probe',
    'cleanup',
  ]);
});
