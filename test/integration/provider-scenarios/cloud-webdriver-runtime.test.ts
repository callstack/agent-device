import type { DaemonWireRequest } from '@agent-device/contracts/command';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, vi } from 'vitest';
import { isRequestCanceledError } from '@agent-device/kernel/errors';
import { BROWSERSTACK_PROVIDER, createBrowserStackRuntime } from './browserstack-runtime.ts';
import type { CloudArtifact } from '@agent-device/contracts/observability';
import type { DeviceLease } from '@agent-device/contracts/device';
import { createProviderDeviceRuntimeRequestProviders } from '../../../src/provider-device-runtime.ts';
import { assertRpcError, assertRpcOk } from './assertions.ts';
import {
  createProviderScenarioHarness,
  withProviderScenarioResource,
  withProviderScenarioTempDir,
} from './harness.ts';
import { runProviderScenario, type ProviderScenarioStep } from './scenario.ts';
import {
  CloudWebDriverTestServer,
  type CloudWebDriverHttpCall,
  type CloudWebDriverTestResponse,
  cloudWebDriverTestJson,
  startCloudWebDriverTestServer,
  type StartedCloudWebDriverTestServer,
} from './cloud-webdriver-test-server.ts';

const WEBDRIVER_PROVIDER = BROWSERSTACK_PROVIDER;
const CLIENT_VERSION = '0.20.3-test';
/** One transparent pixel: enough for a driver answer to be real base64 PNG. */
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('packaged Cloud WebDriver facade drives provider devices through daemon commands', async () => {
  await withProviderScenarioResource(createCloudWebDriverWorld, async (world) => {
    const { daemon, server } = world;
    await withProviderScenarioTempDir('agent-device-cloud-webdriver-', async (tempDir) => {
      const appPath = path.join(tempDir, 'demo.apk');
      fs.writeFileSync(appPath, 'fake apk');
      const lease = await allocateWebDriverLease(daemon);
      const steps = cloudWebDriverScenarioSteps(appPath, lease);
      const releaseStep = steps.at(-1);
      assert.ok(releaseStep);
      await runProviderScenario(daemon, steps.slice(0, -1), {
        flags: leaseFlags(lease.leaseId),
        meta: leaseMeta(lease.leaseId),
      });

      // The lease owner sends only the lease id: the provider scope comes from the session.
      const ownerOnly = { meta: { leaseId: lease.leaseId } };
      const inferredArtifacts = await daemon.callCommand('artifacts', [], {}, ownerOnly);
      const inferredData = assertRpcOk<{
        provider?: string;
        status?: string;
        providerSessionId?: string;
      }>(inferredArtifacts);
      assert.equal(inferredData.provider, WEBDRIVER_PROVIDER);
      assert.equal(inferredData.status, 'ready');
      assert.equal(inferredData.providerSessionId, 'wd-1');

      server.artifactFailuresRemaining = 1;
      const unavailableArtifacts = await daemon.callCommand('artifacts', [], {}, ownerOnly);
      const unavailableData = assertRpcOk<{
        provider?: string;
        status?: string;
        providerSessionId?: string;
        cloudArtifacts?: CloudArtifact[];
      }>(unavailableArtifacts);
      assert.equal(unavailableData.provider, WEBDRIVER_PROVIDER);
      assert.equal(unavailableData.status, 'unavailable');
      assert.equal(unavailableData.providerSessionId, 'wd-1');
      assert.deepEqual(unavailableData.cloudArtifacts, []);

      await runProviderScenario(daemon, [releaseStep], {
        flags: leaseFlags(lease.leaseId),
        meta: leaseMeta(lease.leaseId),
      });
      assertWebDriverCalls(server.calls, lease.leaseId);
    });
  });
}, 15_000);

test('packaged Cloud WebDriver release still returns artifacts when session delete fails', async () => {
  await withProviderScenarioResource(createCloudWebDriverWorld, async (world) => {
    const { daemon, server } = world;
    const lease = await allocateWebDriverLease(daemon);
    server.sessionDeleteFailuresRemaining = 2;

    const release = await daemon.callCommand('lease_release', [], leaseFlags(lease.leaseId), {
      meta: leaseMeta(lease.leaseId),
    });

    const data = assertRpcOk<{
      released?: boolean;
      releaseStatus?: 'unknown';
      provider?: {
        provider?: string;
        providerSessionId?: string;
        warnings?: Array<{ code?: string; message?: string }>;
        cloudArtifacts?: {
          status?: string;
          cloudArtifacts?: Array<{ kind?: string }>;
        };
      };
    }>(release);
    assert.equal(data.released, false);
    assert.equal(data.provider?.provider, WEBDRIVER_PROVIDER);
    assert.equal(data.releaseStatus, 'unknown');
    const overlap = await daemon.callCommand('lease_allocate', [], leaseFlags(), {
      meta: leaseMeta(),
    });
    const unconfirmed = assertRpcError(overlap, 500, 'DEVICE_IN_USE', /release is unknown/);
    assert.equal(
      (unconfirmed.details as Record<string, unknown>)?.releaseReason,
      'provider-release-unconfirmed',
    );

    assert.equal(data.provider?.providerSessionId, 'wd-1');
    assert.equal(data.provider?.warnings?.[0]?.code, 'WEBDRIVER_SESSION_DELETE_FAILED');
    assert.match(data.provider?.warnings?.[0]?.message ?? '', /stale webdriver session/);
    assert.equal(data.provider?.cloudArtifacts?.status, 'ready');
    assert.equal(data.provider?.cloudArtifacts?.cloudArtifacts?.[0]?.kind, 'video');
  });
}, 15_000);

test('packaged Cloud WebDriver orientation rotates through the four-way endpoint', async () => {
  await withProviderScenarioResource(createCloudWebDriverWorld, async (world) => {
    const { daemon, server } = world;
    const lease = await openWebDriverSession(daemon);

    const response = await daemon.callCommand(
      'orientation',
      ['landscape-right'],
      {
        ...leaseFlags(lease.leaseId),
      },
      { meta: leaseMeta(lease.leaseId) },
    );
    const data = assertRpcOk<{ action?: string; orientation?: string }>(response);
    assert.equal(data.action, 'orientation');
    assert.equal(data.orientation, 'landscape-right');

    const rotation = rotationCalls(server);
    assert.deepEqual(
      rotation.map((call) => call.body),
      [{ x: 0, y: 0, z: 270 }],
    );
    // The exact four-way endpoint answered, so the two-way one is never consulted.
    assert.equal(orientationCalls(server).length, 0);
  });
}, 15_000);

test('packaged Cloud WebDriver orientation falls back when the driver lacks the rotation route', async () => {
  await withProviderScenarioResource(createCloudWebDriverWorld, async (world) => {
    const { daemon, server } = world;
    const lease = await openWebDriverSession(daemon);
    server.rotationBehavior = 'unsupported';

    const response = await daemon.callCommand(
      'orientation',
      ['portrait'],
      {
        ...leaseFlags(lease.leaseId),
      },
      { meta: leaseMeta(lease.leaseId) },
    );
    assert.equal(assertRpcOk<{ orientation?: string }>(response).orientation, 'portrait');

    assert.equal(rotationCalls(server).length, 1);
    // Four-way intent collapses onto the two-way endpoint's vocabulary.
    assert.deepEqual(
      orientationCalls(server).map((call) => call.body),
      [{ orientation: 'PORTRAIT' }],
    );
  });
}, 15_000);

test('packaged Cloud WebDriver orientation surfaces a provider failure instead of falling back', async () => {
  await withProviderScenarioResource(createCloudWebDriverWorld, async (world) => {
    const { daemon, server } = world;
    const lease = await openWebDriverSession(daemon);
    server.rotationBehavior = 'server-error';

    const response = await daemon.callCommand(
      'orientation',
      ['portrait'],
      {
        ...leaseFlags(lease.leaseId),
      },
      { meta: leaseMeta(lease.leaseId) },
    );
    const error = response.json.error;
    assert.ok(error, 'expected orientation to fail');
    assert.match(error.message ?? '', /provider rotation backend failed/);

    // A driver that implements the route and failed must not be retried against a different one:
    // doing so would report a backend outage as an orientation-support problem.
    assert.equal(orientationCalls(server).length, 0);
  });
}, 15_000);

test('packaged Cloud WebDriver expiry releases the live provider session', async () => {
  let now = Date.now();
  const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await withProviderScenarioResource(
      async () => await createCloudWebDriverWorld({ leaseTtlMs: 5_000 }),
      async (world) => {
        const lease = await allocateWebDriverLease(world.daemon);
        now = lease.expiresAt + 1;
        await waitForLeaseExpiry(world.server);
        assert.ok(
          world.server.calls.some(
            (call) => call.method === 'DELETE' && call.path === '/wd/hub/session/wd-1',
          ),
        );
      },
    );
  } finally {
    dateSpy.mockRestore();
  }
}, 15_000);

// #2509: on a screen that never goes idle — a looping onboarding video — the driver's
// page-source read outlived the request that asked for it. The client had given up,
// but nothing at the wire said so: the read stayed in flight and every command after
// it, including one that never touches the UI tree, queued behind a capture nobody was
// waiting for. A capture nobody is waiting for has to end, and the session has to stay
// usable after it.
test('packaged Cloud WebDriver cancels an abandoned source capture and keeps its session', async () => {
  await withProviderScenarioResource(createCloudWebDriverWorld, async (world) => {
    const { daemon, server } = world;
    const lease = await openWebDriverSession(daemon);
    server.sourceBehavior = 'never';
    const controller = new AbortController();

    try {
      const capture = daemon.client().capture.snapshot({
        session: 'default',
        signal: controller.signal,
        ...leaseClientOptions(lease.leaseId),
      });
      await waitForSourceRequest(server);
      controller.abort();

      // Bounded on purpose: the bug was that this never returned at all, and a
      // regression should fail here with its reason rather than as a test timeout.
      const canceled = await settleWithin(
        capture,
        3_000,
        'the abandoned capture was still running after its client hung up',
      );
      assert.fail(`an aborted capture unexpectedly succeeded: ${JSON.stringify(canceled)}`);
    } catch (error) {
      assert.equal(isRequestCanceledError(error), true);
      await waitForSourceAbort(server);
      assert.equal(
        sourceCalls(server)[0]?.signal?.aborted,
        true,
        'the abandoned read must be hung up at the wire, not left held by our transport',
      );

      await withProviderScenarioTempDir('agent-device-cloud-webdriver-cancel-', async (tempDir) => {
        // The command that never walks the UI tree still works on the same session —
        // the whole user-visible symptom, in one assertion.
        const shot = await daemon.callCommand(
          'screenshot',
          [path.join(tempDir, 'after-cancel.png')],
          leaseFlags(lease.leaseId),
          { meta: leaseMeta(lease.leaseId) },
        );
        assertRpcOk(shot);
      });
    } finally {
      controller.abort();
    }
  });
}, 20_000);

function sourceCalls(server: FakeWebDriverServer): readonly CloudWebDriverHttpCall[] {
  return server.calls.filter((call) => call.method === 'GET' && call.path.endsWith('/source'));
}

async function settleWithin<T>(work: Promise<T>, budgetMs: number, failure: string): Promise<T> {
  const stillRunning = Symbol('still-running');
  const settled = await Promise.race([
    work,
    new Promise<typeof stillRunning>((resolve) => {
      setTimeout(() => resolve(stillRunning), budgetMs).unref?.();
    }),
  ]);
  assert.notEqual(settled, stillRunning, failure);
  return settled as T;
}

async function waitForSourceRequest(server: FakeWebDriverServer): Promise<void> {
  for (let attempt = 0; attempt < 200 && sourceCalls(server).length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(sourceCalls(server).length > 0, 'the driver never received a page-source request');
}

async function waitForSourceAbort(server: FakeWebDriverServer): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (sourceCalls(server)[0]?.signal?.aborted) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('the client abort did not reach the WebDriver page-source request');
}

async function waitForLeaseExpiry(server: FakeWebDriverServer): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    if (
      server.calls.some((call) => call.method === 'DELETE' && call.path === '/wd/hub/session/wd-1')
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('expired lease did not release the live WebDriver session');
}

async function createCloudWebDriverWorld(params: { leaseTtlMs?: number } = {}) {
  const server = await FakeWebDriverServer.start();
  const runtimes = [
    await createBrowserStackRuntime({
      env: {
        BROWSERSTACK_USERNAME: 'browser-user',
        BROWSERSTACK_ACCESS_KEY: 'browser-key',
        BROWSERSTACK_WEBDRIVER_ENDPOINT: `${server.url}/wd/hub/`,
        BROWSERSTACK_APP_UPLOAD_ENDPOINT: `${server.url}/app-automate/upload`,
        BROWSERSTACK_SESSION_DETAILS_ENDPOINT: `${server.url}/app-automate/sessions`,
      },
      clientVersion: CLIENT_VERSION,
    }),
  ];
  const providers = createProviderDeviceRuntimeRequestProviders(runtimes);
  const providerModules = runtimes.map((runtime) =>
    Object.freeze({ runtime, module: runtime.platformRuntimeModule }),
  );
  const daemon = await createProviderScenarioHarness({
    ...providers,
    deviceInventorySource: providers.deviceInventorySource!,
    platformRuntime: { providerRuntimes: runtimes, providerModules },
    ...(params.leaseTtlMs === undefined ? {} : { leaseTtlMs: params.leaseTtlMs }),
  });
  return {
    daemon,
    server,
    close: async () => {
      await Promise.allSettled(runtimes.map(async (runtime) => await runtime.shutdown()));
      await daemon.close();
      await server.close();
    },
  };
}

async function allocateWebDriverLease(
  daemon: Awaited<ReturnType<typeof createProviderScenarioHarness>>,
): Promise<DeviceLease> {
  const allocate = await daemon.callCommand('lease_allocate', [], leaseFlags(), {
    meta: leaseMeta(),
  });
  const data = assertRpcOk<{
    lease: DeviceLease;
    provider?: {
      capabilities?: { operations?: { snapshot?: { support?: string } } };
    };
  }>(allocate);
  assert.equal(data.provider?.capabilities?.operations?.snapshot?.support, 'partial');
  return data.lease;
}

/** Allocates a lease and opens the app, so interaction commands have a live provider session. */
async function openWebDriverSession(
  daemon: Awaited<ReturnType<typeof createProviderScenarioHarness>>,
): Promise<DeviceLease> {
  const lease = await allocateWebDriverLease(daemon);
  const open = await daemon.callCommand(
    'open',
    ['com.example.demo'],
    { ...leaseFlags(lease.leaseId), snapshot: false },
    {
      meta: leaseMeta(lease.leaseId),
    },
  );
  assertRpcOk(open);
  return lease;
}

function rotationCalls(server: FakeWebDriverServer): readonly CloudWebDriverHttpCall[] {
  return server.calls.filter(
    (call) => call.method === 'POST' && call.path === '/wd/hub/session/wd-1/rotation',
  );
}

function orientationCalls(server: FakeWebDriverServer): readonly CloudWebDriverHttpCall[] {
  return server.calls.filter(
    (call) => call.method === 'POST' && call.path === '/wd/hub/session/wd-1/orientation',
  );
}

function cloudWebDriverScenarioSteps(appPath: string, lease: DeviceLease): ProviderScenarioStep[] {
  return [
    {
      name: 'heartbeat',
      command: 'lease_heartbeat',
      expectData: { provider: { provider: WEBDRIVER_PROVIDER } },
    },
    {
      name: 'install',
      command: 'install',
      positionals: ['com.example.demo', appPath],
      expectData: { platform: 'android', packageName: 'com.example.demo' },
    },
    {
      name: 'open',
      command: 'open',
      positionals: ['com.example.demo'],
      expectData: {
        platform: 'android',
        id: `${WEBDRIVER_PROVIDER}:android:${lease.leaseId}`,
        serial: `${WEBDRIVER_PROVIDER}:android:${lease.leaseId}`,
      },
    },
    { name: 'click', command: 'click', positionals: ['10', '20'], expectData: { x: 10, y: 20 } },
    {
      name: 'fill',
      command: 'fill',
      positionals: ['12', '24', 'hello cloud'],
      expectData: { x: 12, y: 24, text: 'hello cloud' },
    },
    {
      name: 'snapshot',
      command: 'snapshot',
      assert: (response) => {
        const data = assertRpcOk<{
          nodes?: Array<{
            label?: string;
            identifier?: string;
            depth?: number;
            parentIndex?: number;
            hittable?: boolean;
          }>;
        }>(response);
        assert.equal(data.nodes?.[1]?.label, 'Login');
        assert.equal(data.nodes?.[1]?.identifier, 'com.example:id/login');
        assert.equal(data.nodes?.[1]?.depth, 1);
        assert.equal(data.nodes?.[1]?.parentIndex, 0);
        assert.equal(data.nodes?.[1]?.hittable, true);
      },
    },
    {
      name: 'scroll',
      command: 'scroll',
      positionals: ['down'],
      flags: { pixels: 200 },
      expectData: { direction: 'down', distance: 200 },
    },
    {
      name: 'artifacts',
      command: 'artifacts',
      expectData: {
        provider: WEBDRIVER_PROVIDER,
        status: 'ready',
        providerSessionId: 'wd-1',
      },
    },
    {
      name: 'release',
      command: 'lease_release',
      assert: (response) => {
        const data = assertRpcOk<{
          released?: boolean;
          provider?: {
            provider?: string;
            providerSessionId?: string;
            cloudArtifacts?: {
              status?: string;
              cloudArtifacts?: Array<{ kind?: string }>;
            };
          };
        }>(response);
        assert.equal(data.released, true);
        assert.equal(data.provider?.provider, WEBDRIVER_PROVIDER);
        assert.equal(data.provider?.providerSessionId, 'wd-1');
        assert.equal(data.provider?.cloudArtifacts?.status, 'ready');
        assert.equal(data.provider?.cloudArtifacts?.cloudArtifacts?.[0]?.kind, 'video');
      },
    },
  ];
}

function assertWebDriverCalls(calls: readonly CloudWebDriverHttpCall[], leaseId: string): void {
  const paths = calls.map((call) => `${call.method} ${call.path}`);
  for (const expected of [
    'POST /wd/hub/session',
    'POST /app-automate/upload',
    'POST /wd/hub/session/wd-1/appium/device/install_app',
    'POST /wd/hub/session/wd-1/appium/device/activate_app',
    'POST /wd/hub/session/wd-1/actions',
    'POST /wd/hub/session/wd-1/element/focused-field/clear',
    'POST /wd/hub/session/wd-1/element/focused-field/value',
    'GET /wd/hub/session/wd-1/source',
    'DELETE /wd/hub/session/wd-1',
    'GET /app-automate/sessions/wd-1.json',
  ]) {
    assert.ok(paths.includes(expected), `missing WebDriver transcript call: ${expected}`);
  }
  const clearIndex = paths.indexOf('POST /wd/hub/session/wd-1/element/focused-field/clear');
  const valueIndex = paths.indexOf('POST /wd/hub/session/wd-1/element/focused-field/value');
  assert.ok(clearIndex < valueIndex);
  assert.deepEqual(calls[valueIndex]?.body, {
    text: 'hello cloud',
    value: Array.from('hello cloud'),
  });
  const create = calls.find((call) => call.path === '/wd/hub/session');
  assert.deepEqual(create?.body, {
    capabilities: {
      alwaysMatch: {
        platformName: 'Android',
        'appium:deviceName': 'Google Pixel 8',
        'appium:platformVersion': '14.0',
        'appium:app': 'bs://app-id',
        'bstack:options': {
          projectName: 'agent-device',
          buildName: 'run-a',
          sessionName: leaseId,
        },
      },
    },
  });
  const install = calls.find((call) => call.path.endsWith('/appium/device/install_app'));
  assert.deepEqual(install?.body, { appPath: 'bs://uploaded-app' });
  for (const call of calls) {
    assert.equal(call.headers['x-agent-device-client'], 'agent-device-cli');
    assert.equal(call.headers['x-agent-device-version'], CLIENT_VERSION);
  }
}

const W3C_ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';
/** Spans the viewport, so whatever coordinate a scenario fills lands inside it. */
const FOCUSED_FIELD_RECT = { x: 0, y: 0, width: 1080, height: 1920 };

class FakeWebDriverServer extends CloudWebDriverTestServer {
  artifactFailuresRemaining = 0;
  sessionDeleteFailuresRemaining = 0;
  /**
   * How the driver answers `GET /source`. `never` is a driver still walking a UI
   * that never goes idle: the read stays in flight until the caller's own
   * cancellation reaches it, which is the only way to test what a client giving up
   * actually does to the session (#2509).
   */
  sourceBehavior: 'ok' | 'never' = 'ok';
  /**
   * How the driver answers `POST /rotation`. `unsupported` is a driver that does not implement the
   * route; `server-error` is one that implements it and failed. Orientation must treat those
   * differently — only the first earns a fallback.
   */
  rotationBehavior: 'ok' | 'unsupported' | 'server-error' = 'ok';

  static async start(): Promise<StartedCloudWebDriverTestServer<FakeWebDriverServer>> {
    return await startCloudWebDriverTestServer(new FakeWebDriverServer());
  }

  protected respond(call: CloudWebDriverHttpCall) {
    // Routes are a table rather than a switch: every added endpoint would otherwise widen one
    // function's branch count, and this fake grows an endpoint per provider feature.
    if (call.method === 'GET' && /\/element\/[^/]+\/rect$/.test(call.path)) {
      return cloudWebDriverTestJson({ value: FOCUSED_FIELD_RECT });
    }
    const route = this.routes[`${call.method} ${call.path}`];
    return route ? route() : cloudWebDriverTestJson({ value: null });
  }

  private get routes(): Record<string, () => CloudWebDriverTestResponse> {
    return {
      'POST /wd/hub/session': () =>
        cloudWebDriverTestJson({
          value: { sessionId: 'wd-1', capabilities: { platformName: 'Android' } },
        }),
      'POST /app-automate/upload': () => cloudWebDriverTestJson({ app_url: 'bs://uploaded-app' }),
      'GET /wd/hub/session/wd-1/source': () =>
        this.sourceBehavior === 'never'
          ? { body: null, neverAnswers: true }
          : cloudWebDriverTestJson({ value: fakeWebDriverSource() }),
      'GET /wd/hub/session/wd-1/screenshot': () =>
        cloudWebDriverTestJson({ value: TINY_PNG_BASE64 }),
      'GET /wd/hub/session/wd-1/window/rect': () =>
        cloudWebDriverTestJson({ value: { x: 0, y: 0, width: 1080, height: 1920 } }),
      'DELETE /wd/hub/session/wd-1/actions': () =>
        cloudWebDriverTestJson(
          { value: { message: 'The requested resource could not be found.' } },
          500,
        ),
      // This fake stands in for a conformant driver, so it answers the focus
      // probes `fill` witnesses with. Text-entry semantics themselves live in
      // cloud-webdriver-ios-text-entry.test.ts, which models focus properly;
      // here the field is simply always focused so the facade wiring is what
      // the scenario exercises.
      'GET /wd/hub/session/wd-1/element/active': () =>
        cloudWebDriverTestJson({ value: { [W3C_ELEMENT_KEY]: 'focused-field' } }),
      'GET /wd/hub/session/wd-1/appium/device/is_keyboard_shown': () =>
        cloudWebDriverTestJson({ value: true }),
      'POST /wd/hub/session/wd-1/rotation': () => this.rotationResponse(),
      'POST /wd/hub/session/wd-1/orientation': () => cloudWebDriverTestJson({ value: null }),
      'DELETE /wd/hub/session/wd-1': () => this.deleteSessionResponse(),
      'GET /app-automate/sessions/wd-1.json': () => this.artifactResponse(),
    };
  }

  private rotationResponse() {
    if (this.rotationBehavior === 'unsupported') {
      return cloudWebDriverTestJson(
        { value: { error: 'unknown command', message: 'Unknown command: rotation' } },
        404,
      );
    }
    if (this.rotationBehavior === 'server-error') {
      return cloudWebDriverTestJson(
        { value: { message: 'provider rotation backend failed' } },
        502,
      );
    }
    return cloudWebDriverTestJson({ value: 'ROTATION_0' });
  }

  private deleteSessionResponse() {
    if (this.sessionDeleteFailuresRemaining > 0) {
      this.sessionDeleteFailuresRemaining -= 1;
      return cloudWebDriverTestJson({ value: { message: 'stale webdriver session' } }, 500);
    }
    return cloudWebDriverTestJson({ value: null });
  }

  private artifactResponse() {
    if (this.artifactFailuresRemaining > 0) {
      this.artifactFailuresRemaining -= 1;
      return cloudWebDriverTestJson({ message: 'provider artifact lookup failed' }, 500);
    }
    return cloudWebDriverTestJson({
      automation_session: {
        video_url: 'https://provider.example/video.mp4',
        appium_logs_url: 'https://provider.example/appium.log',
        device_logs_url: 'https://provider.example/device.log',
        browser_url: 'https://provider.example/session',
        public_url: 'https://provider.example/public',
      },
    });
  }
}

function fakeWebDriverSource(): string {
  return (
    '<hierarchy><node text="Root" bounds="[0,0][100,40]" displayed="true">' +
    '<node text="Login" resource-id="com.example:id/login" bounds="[10,20][110,70]" displayed="true" />' +
    '<android.widget.ListView resource-id="com.example:id/results" bounds="[0,279][1080,1496]" displayed="true" />' +
    '</node></hierarchy>'
  );
}

function leaseFlags(leaseId?: string): DaemonWireRequest['flags'] {
  return {
    platform: 'android',
    tenant: 'team-a',
    runId: 'run-a',
    leaseId,
    leaseProvider: WEBDRIVER_PROVIDER,
    device: 'Google Pixel 8',
    providerApp: 'bs://app-id',
    providerOsVersion: '14.0',
    providerProject: 'agent-device',
    providerBuild: 'run-a',
    providerSessionName: leaseId,
  };
}

function leaseMeta(leaseId?: string): DaemonWireRequest['meta'] {
  return {
    tenantId: 'team-a',
    runId: 'run-a',
    leaseId,
    leaseBackend: 'android-instance',
    leaseProvider: WEBDRIVER_PROVIDER,
    deviceKey: 'webdriver-android-a',
    clientId: 'client-a',
  };
}

function leaseClientOptions(leaseId: string) {
  return {
    platform: 'android' as const,
    target: 'mobile' as const,
    tenant: 'team-a',
    runId: 'run-a',
    leaseId,
    leaseBackend: 'android-instance' as const,
    leaseProvider: WEBDRIVER_PROVIDER,
    deviceKey: 'webdriver-android-a',
    clientId: 'client-a',
    device: 'Google Pixel 8',
    providerApp: 'bs://app-id',
    providerOsVersion: '14.0',
    providerProject: 'agent-device',
    providerBuild: 'run-a',
    providerSessionName: leaseId,
  };
}
