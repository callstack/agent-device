import fs from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { startDaemonRuntime, type DaemonRuntimeController } from '@agent-device/daemon';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import type { DaemonResponse } from '@agent-device/daemon-client';
import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import { bindHostedDaemon } from '../cli/connection/cloud-attachment.ts';
import {
  cloudAttachmentPath,
  readCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { hostedPluginDaemonDir } from '../cli/connection/cloud-plugin-attachment.ts';
import { createDaemonRuntimeDeps } from '../daemon-composition.ts';
import { runCliCapture, type CapturedDaemonRequest } from './cli-capture.ts';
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
const runtimes: DaemonRuntimeController[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(runtimes.splice(0).map(async (runtime) => await runtime.close()));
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

/**
 * Serves each CLI daemon request from a real attachment daemon, started on the first request for
 * the generation connect staged, as the CLI's own daemon launch would.
 */
function attachmentDaemon(env: ReturnType<typeof cloudEnv>) {
  const location = locationOf(env);
  let runtime: DaemonRuntimeController | undefined;
  return async (request: CapturedDaemonRequest): Promise<DaemonResponse> => {
    if (!runtime) {
      const generation = readCloudConnection(location)!.generation;
      const stateDir = hostedPluginDaemonDir(location, { generation });
      const host = createTestHostEnvironment({
        env: {
          ...env,
          AGENT_DEVICE_CLOUD_API_KEY: undefined,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
          AGENT_DEVICE_HOSTED_ATTACHMENT: JSON.stringify({ ...location, generation }),
        },
      });
      runtime = await startDaemonRuntime({
        host,
        bindAttachment: async (directory) => bindHostedDaemon(host, directory),
        ownership: 'embedded',
        composeDeps: createDaemonRuntimeDeps,
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      });
      runtimes.push(runtime);
    }
    const reply = await realFetch(`http://127.0.0.1:${runtime.httpPort}/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${runtime.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: String(request.meta?.requestId ?? 'probe'),
        method: 'agent_device.command',
        params: request,
      }),
    });
    const body = (await reply.json()) as {
      result?: DaemonResponse;
      error?: { message?: string; data?: Record<string, unknown> };
    };
    if (body.result) return body.result;
    // A JSON-RPC error carries the daemon failure in `data`, as the daemon client reads it.
    const data = body.error?.data ?? {};
    return {
      ok: false,
      error: {
        code: String(data.code ?? 'COMMAND_FAILED'),
        message: String(data.message ?? body.error?.message ?? 'Daemon RPC request failed'),
        ...(data.details && typeof data.details === 'object'
          ? { details: data.details as Record<string, unknown> }
          : {}),
        ...(typeof data.hint === 'string' ? { hint: data.hint } : {}),
      },
    } as DaemonResponse;
  };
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
