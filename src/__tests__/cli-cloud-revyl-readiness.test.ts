import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import {
  cloudAttachmentPath,
  readCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { hostedReadinessReply, runCliCapture } from './cli-capture.ts';
import { attachmentDaemon } from './cli-cloud-attachment-daemon.fixtures.ts';
import {
  cloudEnv,
  hostedDevice,
  locationOf,
  stubFetchWithReceipts,
} from './cli-cloud-session.fixtures.ts';

vi.mock('@agent-device/plugins/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/plugins/store')>()),
  storePluginCandidates: async () => [
    {
      source: 'store' as const,
      package: '@agent-device/revyl',
      load: async () => (await import('@agent-device/revyl')).default(),
    },
  ],
}));

/** The network as the test found it: the daemon's own loopback RPC goes through it. */
const realFetch = globalThis.fetch;

afterEach(() => {
  vi.unstubAllGlobals();
});

const token = 'fixture-booked-revyl-token';
const REVYL = 'https://backend.revyl.ai';
const route = '/api/v1/execution/device-proxy/wr_FAKE000000';
const deviceSession = '/api/v1/execution/device-sessions/ds_FAKE000000';
const ANDROID_HIERARCHY =
  '<hierarchy rotation="0"><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.android.launcher" bounds="[0,0][1080,2400]"><android.widget.TextView class="android.widget.TextView" package="com.android.launcher" text="Phone" bounds="[40,1200][300,1300]" displayed="true" enabled="true" /></android.widget.FrameLayout></hierarchy>';
const IOS_HIERARCHY = JSON.stringify([
  {
    type: 'Application',
    label: 'SpringBoard',
    frame: { x: 0, y: 0, width: 390, height: 844 },
    children: [{ type: 'Icon', label: 'Settings', frame: { x: 20, y: 80, width: 60, height: 60 } }],
  },
]);

/** Revyl's device proxy: the health and screen reads a readiness check makes. */
function answerRevyl(platform: 'ios' | 'android', action: string): Response {
  if (action === 'health')
    return Response.json({ device_connected: true, screen_width: 1080, screen_height: 2400 });
  if (action !== 'hierarchy') return Response.json({ success: true });
  return new Response(platform === 'android' ? ANDROID_HIERARCHY : IOS_HIERARCHY, {
    headers: { 'content-type': platform === 'android' ? 'application/xml' : 'application/json' },
  });
}

/** The cloud API: a create that books the session as a direct attachment for the Revyl package. */
function answerCloud(platform: 'ios' | 'android', init: RequestInit): Response {
  if (init.method === 'POST') {
    const data = {
      deviceProxyUrl: `${REVYL}${route}`,
      deviceSessionUrl: `${REVYL}${deviceSession}`,
    };
    const attach = {
      kind: 'plugin',
      plugin: '@agent-device/revyl',
      token,
      expiresAt: hostedDevice.deadlineAt,
      data,
    };
    const session = { ...hostedDevice, vendor: 'revyl', transport: 'plugin', platform, attach };
    return Response.json(session, { status: 201 });
  }
  if (init.method === 'GET') return Response.json({ id: hostedDevice.id, state: 'running' });
  return new Response(null, { status: 204 });
}

/**
 * The cloud API and Revyl's device proxy, recording each device action Revyl receives and each
 * cloud API call.
 */
function stubCloudAndRevyl(platform: 'ios' | 'android') {
  const routed: { path: string; authorization: string | null }[] = [];
  const cloudCalls: URL[] = [];
  stubFetchWithReceipts(async (url: URL, init: RequestInit) => {
    if (url.hostname === '127.0.0.1') return await realFetch(url, init);
    if (url.origin !== REVYL || !url.pathname.startsWith(`${route}/`)) {
      cloudCalls.push(url);
      return answerCloud(platform, init);
    }
    const action = url.pathname.slice(route.length + 1);
    routed.push({
      path: `${init.method ?? 'GET'} ${action}`,
      authorization: new Headers(init.headers).get('authorization'),
    });
    return answerRevyl(platform, action);
  });
  const reattaches = () => cloudCalls.filter((url) => url.searchParams.get('attach') === '1');
  return { routed, reattaches };
}

test.each(['ios', 'android'] as const)(
  'connect cloud commits a booked Revyl %s session through the real readiness check',
  async (platform) => {
    const env = {
      ...cloudEnv(),
      AGENT_DEVICE_HOME: mkdtempForTestSync('hosted-revyl-home-'),
      REVYL_API_KEY: 'fixture-own-revyl-key',
    };
    const { routed } = stubCloudAndRevyl(platform);

    const connected = await runCliCapture(['connect', 'cloud', '--platform', platform, '--json'], {
      env,
      sendToDaemon: attachmentDaemon(env),
      hostedReadiness: false,
    });

    expect(connected.code, connected.stdout).toBeNull();
    expect(readCloudConnection(locationOf(env))?.phase).toBe('committed');
    expect(readRemoteConnectionState(locationOf(env))?.cloudSession).toMatchObject({
      plugin: '@agent-device/revyl',
    });
    // Revyl declares no text-size read, so the readiness check read the screen instead.
    expect(connected.calls.map(({ command }) => command)).toEqual(
      expect.arrayContaining(['settings', 'snapshot']),
    );
    expect(routed.map(({ path }) => path)).toEqual(
      expect.arrayContaining(['GET health', 'GET hierarchy']),
    );
    expect(routed.every(({ authorization }) => authorization === `Bearer ${token}`)).toBe(true);
    expect(connected.stdout + connected.stderr).not.toContain(token);
  },
);

test('a saved Revyl attachment without Revyl URLs is refused with its hint before any daemon or renewal', async () => {
  const env = {
    ...cloudEnv(),
    AGENT_DEVICE_HOME: mkdtempForTestSync('hosted-revyl-home-'),
  };
  const { reattaches } = stubCloudAndRevyl('android');
  const connected = await runCliCapture(['connect', 'cloud', '--platform', 'android', '--json'], {
    env,
    sendToDaemon: attachmentDaemon(env),
    hostedReadiness: false,
  });
  expect(connected.code, connected.stdout).toBeNull();
  const sidecarPath = cloudAttachmentPath(locationOf(env));
  const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
  // The credential ends within the renewal lead, so only the inspection keeps connect from renewing.
  const soon = new Date(Date.now() + 60_000).toISOString();
  const attach = { ...sidecar.attach, expiresAt: soon, data: {} };
  fs.writeFileSync(sidecarPath, JSON.stringify({ ...sidecar, attach }));
  const daemon = vi.fn();

  for (const argv of [
    ['snapshot', '--json'],
    ['connect', 'cloud', '--platform', 'android', '--json'],
  ]) {
    const refused = await runCliCapture(argv, { env, sendToDaemon: daemon });
    expect(refused.code, argv.join(' ')).toBe(1);
    expect(JSON.parse(refused.stdout).error).toMatchObject({
      details: { reason: 'provider-attachment-invalid' },
      hint: 'Run agent-device disconnect in this session, then connect again.',
    });
  }
  expect(daemon).not.toHaveBeenCalled();
  expect(reattaches()).toHaveLength(0);
  expect(readCloudConnection(locationOf(env))?.attachmentRefresh).toBeUndefined();
});

test('Revyl refuses launch arguments before clearing, relaunching or opening a URL', async () => {
  const env = { ...cloudEnv(), AGENT_DEVICE_HOME: mkdtempForTestSync('revyl-launch-args-') };
  const { routed } = stubCloudAndRevyl('ios');
  const options = { env, sendToDaemon: attachmentDaemon(env), hostedReadiness: false };
  const run = (...argv: string[]) => runCliCapture([...argv, '--json'], options);
  const connected = await run('connect', 'cloud', '--platform', 'ios');
  expect(connected.code, connected.stdout).toBeNull();

  const app = 'com.example.app';
  const url = 'demo://checkout';
  const before = routed.length;
  for (const { args, clearAppState } of [
    { args: [app], clearAppState: true },
    { args: [app, '--relaunch'] },
    { args: [url] },
    { args: [app, url] },
  ]) {
    const refused = await runCliCapture(['open', ...args, '--launch-args', 'x', '--json'], {
      ...options,
      // Replay supplies clearAppState on the daemon request. The CLI has no switch for it.
      sendToDaemon: (req) =>
        options.sendToDaemon(
          clearAppState && req.command === 'open'
            ? { ...req, flags: { ...req.flags, clearAppState } }
            : req,
        ),
    });
    expect(
      routed.slice(before).map(({ path }) => path),
      args.join(' '),
    ).toEqual([]);
    expect(refused.code, refused.stdout).toBe(1);
    expect(JSON.parse(refused.stdout).error, refused.stdout).toMatchObject({
      code: 'UNSUPPORTED_OPERATION',
      details: { reason: 'unsupported-provider-mode' },
      hint: expect.stringContaining('deep link'),
    });
  }

  const opened = await run('open', app, '--no-snapshot');
  expect(opened.code, opened.stdout).toBeNull();
  expect(routed.slice(before).map(({ path }) => path)).toEqual(['POST launch']);
  const closed = await run('close');
  expect(closed.code, closed.stdout).toBeNull();
});

const url = 'demo://checkout';
const app = 'com.example.app';
const grant = ['settings', 'permission', 'grant'];
const location = ['settings', 'location'];
const splitView = ['gesture', 'swipe', 'split-view-left'];
const bundleUrl = 'https://example.test/app.js';
const bundle = ['open', app, '--bundle-url', bundleUrl];
const metroHint = 'Run open without Metro settings';
const batch = (command: string, input: Record<string, unknown> = {}) => [
  'batch',
  '--steps',
  JSON.stringify([{ command, input }]),
];
const runner = ['screenshot', '--capture-backend', 'runner'];
const mask = ['--screen-mask', 'black'];
const liveDiff = ['diff', 'screenshot', '--baseline', 'before.png', ...mask];
const maskReason = 'screenshot-screen-mask-unsupported';
const pathGesture = JSON.stringify({
  durationMs: 200,
  samples: [0, 100, 200].map((offsetMs) => ({ offsetMs, point: { x: 10 + offsetMs, y: 10 } })),
});

async function freshRevylProfile(platform: string) {
  const home = mkdtempForTestSync('revyl-profile-');
  const env = { ...cloudEnv(), AGENT_DEVICE_HOME: home, REVYL_API_KEY: 'fixture-key' };
  const fetch = vi.fn(async () => Response.json({ uuid: 'user-1' }));
  vi.stubGlobal('fetch', fetch);
  const connect = ['connect', 'revyl', '--platform', platform, '--json'];
  const connected = await runCliCapture(connect, { env });
  expect(connected.code, connected.stdout).toBeNull();
  const profile = readRemoteConnectionState(locationOf(env));
  expect(profile?.leaseProvider).toBe('revyl');
  expect(profile?.leaseId).toBeUndefined();
  fetch.mockClear();
  return { env, fetch };
}

test('a fresh Revyl batch prepares a test script only once at dispatch', async () => {
  const { env } = await freshRevylProfile('ios');
  const script = path.join(env.AGENT_DEVICE_HOME, 'suite.ad');
  fs.writeFileSync(script, 'back\n');
  using reads = vi.spyOn(fs, 'readFileSync');
  const result = await runCliCapture([...batch('test', { paths: [script] }), '--json'], {
    env,
    sendToDaemon: async (req) => hostedReadinessReply(req) ?? { ok: true, data: { results: [] } },
  });
  expect(result.code, result.stdout).toBeNull();
  expect(result.calls.map(({ command }) => command)).toEqual(['lease_allocate', 'batch']);
  expect(reads.mock.calls.filter(([file]) => file === script)).toHaveLength(1);
});

test.each([
  ['ios', ['back'], 'back button', undefined],
  ['ios', batch('back'), 'back button', undefined],
  ['ios', batch('open', { app, bundleUrl }), metroHint, undefined],
  ['android', batch('snapshot', { customActions: true }), 'Custom snapshot actions', batch('back')],
  ['ios', batch('gesture', { kind: 'pinch', scale: 2 }), 'multi-touch', undefined],
  ['android', ['clipboard', 'read'], 'pasteboard', ['back']],
  ['ios', runner, undefined, ['screenshot'], 'screenshot-capture-backend-unsupported'],
  ['android', ['screenshot', ...mask], undefined, ['screenshot'], maskReason],
  ['ios', liveDiff, undefined, undefined, maskReason],
  ['ios', ['snapshot', '--actions'], 'Custom snapshot actions', ['snapshot']],
  ['android', ['orientation', 'auto'], 'sensor', ['orientation', 'portrait']],
  ['ios', ['settings', 'text-size'], 'this setting', ['settings', 'appearance', 'dark']],
  ['android', ['settings', 'wifi', 'off'], 'this setting', [...location, 'on']],
  ['ios', ['gesture', 'pinch', '2'], 'multi-touch', ['gesture', 'pan', '10', '20', '30', '40']],
  ['android', [...location, 'off'], 'location services off', undefined],
  ['ios', [...location, 'on'], 'location services on', [...location, 'set', '1', '2']],
  ['ios', [...grant, 'photos', 'limited'], 'permission mode', [...grant, 'photos']],
  ['ios', [...grant, 'location-always'], 'location-always', [...grant, 'location']],
  ['ios', splitView, 'inner panel', ['gesture', 'swipe', 'left'], 'split_view_unavailable'],
  ['ios', ['gesture', 'path', pathGesture], 'held-drag', undefined],
  ['android', ['boot', '--headless'], 'Headless boot', ['boot']],
  ['ios', bundle, metroHint, ['open', app, '--launch-url', url]],
  ['ios', ['open', url, '--launch-args', 'x'], 'deep link', undefined],
] as const)(
  'a fresh Revyl %s profile refuses %j before allocation',
  async (platform, argv, hint, control, reason: string = 'unsupported-provider-mode') => {
    const { env, fetch } = await freshRevylProfile(platform);
    const refused = await runCliCapture([...argv, '--json'], { env });
    expect(refused.calls).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    const { error } = JSON.parse(refused.stdout);
    expect(error).toMatchObject({ code: 'UNSUPPORTED_OPERATION', details: { reason } });
    if (hint) expect(error.hint).toContain(hint);
    if (hint === metroHint)
      expect(error).toMatchObject({
        message:
          'open with --metro-host, --metro-port or --bundle-url is not supported on this device',
        details: { dispatched: 'no' },
      });
    if (!control) return;
    const data =
      control[0] === 'batch'
        ? { results: [{ step: 1, command: 'back', data: {} }], executed: 1, total: 1 }
        : { path: 'capture.png' };
    const allowed = await runCliCapture([...control, '--json'], {
      env,
      sendToDaemon: async (req) => hostedReadinessReply(req) ?? { ok: true, data },
    });
    expect(allowed.code, allowed.stdout).toBeNull();
    expect(allowed.calls.map(({ command }) => command)).toEqual(['lease_allocate', control[0]]);
    if (control[0] === 'batch')
      expect(allowed.calls[1]?.flags?.batchSteps).toMatchObject([{ command: 'back' }]);
  },
);

function expectUnknownOwner(snapshot: unknown) {
  expect(snapshot).toMatchObject({ nodes: expect.arrayContaining([expect.any(Object)]) });
  expect(snapshot).not.toHaveProperty('appBundleId');
  expect(snapshot).not.toHaveProperty('appName');
}

test.each(['ios', 'android'] as const)(
  'Revyl %s keeps snapshot and URL identity separate from the session app across fresh leases',
  async (platform) => {
    const env = { ...cloudEnv(), AGENT_DEVICE_HOME: mkdtempForTestSync('revyl-identity-') };
    const { routed } = stubCloudAndRevyl(platform);
    const options = { env, sendToDaemon: attachmentDaemon(env), hostedReadiness: false };
    const run = async (...argv: string[]) => {
      const result = await runCliCapture([...argv, '--json'], options);
      expect(result.code, result.stdout + result.stderr).toBeNull();
      return { calls: result.calls, data: JSON.parse(result.stdout).data };
    };
    const first = async (...argv: string[]) => {
      const { calls, data } = await run(...argv);
      expect(calls.map(({ command }) => command)).toContain('lease_allocate');
      return data;
    };
    await run('connect', 'cloud', '--platform', platform);
    await run('close');
    const checkUrl = (data: Record<string, unknown>) => {
      expect(data).toMatchObject({ startup: { appTarget: url } });
      expect(data).not.toHaveProperty('appBundleId');
      expect(data).not.toHaveProperty('appName');
      expect(data.startup).not.toHaveProperty('appBundleId');
      expect(data.warnings ?? []).not.toContainEqual(expect.stringContaining('restart'));
      expectUnknownOwner(data.snapshot);
    };
    expectUnknownOwner(await first('snapshot'));
    await run('close');
    checkUrl(await first('open', url));
    await run('close');
    const openPair = async (...launch: string[]) => {
      const data = await first('open', app, ...launch);
      expect(data).toMatchObject({ appBundleId: app, startup: { appBundleId: app } });
      const restart = data.warnings?.some((w: string) => w.includes('restart'));
      expect(restart ?? false).toBe(platform === 'ios');
      expectUnknownOwner(data.snapshot);
    };
    await openPair(url);
    expectUnknownOwner((await run('snapshot')).data);
    const { data: launched } = await run('open', app, '--no-snapshot');
    expect(launched.appBundleId).toBe(app);
    expect(launched.warnings ?? []).not.toContainEqual(expect.stringContaining('restart'));
    const before = routed.length;
    const { data } = await run('open', url);
    const actions = () => routed.slice(before).map(({ path }) => path);
    expect(actions()).toEqual(['POST open_url', 'GET hierarchy']);
    checkUrl(data);
    await run('close');
    expect(actions()).toContain('POST kill_app');
    await openPair('--launch-url', url);
    await run('close');
  },
);

test.each(['ios', 'android'] as const)(
  'an attached Revyl %s session reports each device-credential refusal and sends nothing',
  async (platform) => {
    const env = { ...cloudEnv(), AGENT_DEVICE_HOME: mkdtempForTestSync('revyl-credential-') };
    const { routed } = stubCloudAndRevyl(platform);
    const options = { env, sendToDaemon: attachmentDaemon(env), hostedReadiness: false };
    const run = (...argv: string[]) => runCliCapture([...argv, '--json'], options);
    expect((await run('connect', 'cloud', '--platform', platform)).code).toBeNull();
    expect((await run('open', app, '--no-snapshot')).code).toBeNull();

    const before = routed.length;
    for (const args of [
      ['appearance', 'dark'],
      ['location', 'set', '43.65', '-79.38'],
      ['location', 'on'],
      ['permission', 'grant', 'camera', '--app', app],
      ['clear-app-state', '--app', app],
    ]) {
      const refused = await run('settings', ...args);
      expect(refused.code, args.join(' ')).toBe(1);
      expect(refused.calls.map(({ command }) => command)).toContain('settings');
      expect(JSON.parse(refused.stdout).error, refused.stdout).toMatchObject({
        code: 'UNSUPPORTED_OPERATION',
        details: { reason: 'provider-device-credential-limit' },
        hint: expect.stringContaining('account credential'),
      });
    }
    expect(routed.slice(before)).toEqual([]);
    expect((await run('snapshot')).code).toBeNull();
    expect(routed.slice(before).map(({ path }) => path)).toEqual(['GET hierarchy']);
  },
);
