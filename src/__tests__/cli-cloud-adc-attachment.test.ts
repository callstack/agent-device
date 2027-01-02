import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { startDaemonRuntime } from '@agent-device/daemon';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import * as browserLaunch from '../cli/browser-launch.ts';
import { bindCloudAttachment, bindHostedDaemon } from '../cli/connection/cloud-attachment.ts';
import {
  cloudAttachmentPath,
  readCloudConnection,
} from '../cli/connection/cloud-connection-record.ts';
import { createDaemonRuntimeDeps } from '../daemon-composition.ts';
import { runCliCapture } from './cli-capture.ts';
import { attachmentDaemon } from './cli-cloud-attachment-daemon.fixtures.ts';
import { cloudEnv, hostedDevice, locationOf, stubCloudApi } from './cli-cloud-session.fixtures.ts';

const { stop } = vi.hoisted(() => ({ stop: vi.fn(async () => undefined) }));

vi.mock('@agent-device/daemon-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/daemon-client')>()),
  stopRecordedDaemon: stop,
}));

vi.mock('@agent-device/plugins/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/plugins/store')>()),
  storePluginCandidates: async (env: NodeJS.ProcessEnv) =>
    env.TEST_HOSTED_ADC
      ? [
          {
            source: 'store' as const,
            package: '@agent-device/adc',
            load: async () => (await import('@agent-device/adc')).default(),
          },
        ]
      : [],
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  stop.mockReset();
});

const apiUrl = 'https://api.adc.example';
const lease = 'a0000000-0000-4000-8000-000000000001';
const adbWebSocketUrl = `wss://api.adc.example/v2/leases/${lease}/adb`;
const leaseToken = 'fixture-adc-lease-credential';
const viewerCredential = 'fixture-adc-viewer-credential';
const viewerUrl = `${apiUrl}/v2/leases/${lease}/viewer#${viewerCredential}`;
const ambientKey = 'fixture-ambient-adc-key';
const ADC_CREDENTIAL_VARIABLES = [
  'ADC_API_KEY',
  'ADC_API_URL',
  'ADC_ADB_WEBSOCKET_URL',
  'ADC_LEASE_TOKEN',
];

function adcSession(target: 'mobile' | 'tv') {
  return {
    ...hostedDevice,
    vendor: 'adc',
    transport: 'plugin',
    platform: 'android',
    viewerUrl,
    attach: {
      kind: 'plugin',
      plugin: '@agent-device/adc',
      token: leaseToken,
      expiresAt: hostedDevice.deadlineAt,
      data: { target, apiUrl, adbWebSocketUrl },
    },
  };
}

function adcEnv(plugin: 'installed' | 'missing') {
  return {
    ...cloudEnv(),
    AGENT_DEVICE_HOME: mkdtempForTestSync('hosted-adc-home-'),
    TEST_HOSTED_ADC: plugin === 'installed' ? '1' : undefined,
    ADC_API_KEY: ambientKey,
    ADC_API_URL: 'https://ambient.adc.example',
    ADC_ADB_WEBSOCKET_URL: 'wss://ambient.adc.example/v2/leases/ambient/adb',
    ADC_LEASE_TOKEN: 'fixture-ambient-lease-token',
  };
}

const connectAdc = ['connect', 'cloud', '--platform', 'android', '--vendor', 'adc', '--json'];

function savedFiles(directory: string): string[] {
  return fs
    .readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

test('connect cloud --vendor adc offers no plugin without it and refuses a plugin session the service books anyway', async () => {
  const env = adcEnv('missing');
  const cloud = stubCloudApi();
  cloud.mockResolvedValueOnce(Response.json(adcSession('mobile'), { status: 201 }));

  const result = await runCliCapture(connectAdc, { env });

  expect(result.code).toBe(1);
  const { error } = JSON.parse(result.stdout);
  expect(error.details).toMatchObject({
    reason: 'cloud_transport_unsupported',
  });
  expect(JSON.parse(String(cloud.mock.calls[0]?.[1].body)).accepts).toEqual([
    'agent-device-daemon',
  ]);
  expect(cloud.mock.calls.map(([, init]) => init.method)).toContain('DELETE');
  expect(readCloudConnection(locationOf(env))).toBeNull();
});

test('automatic selection offers ADC only while the plugin is installed', async () => {
  const offered: unknown[] = [];
  for (const plugin of ['missing', 'installed'] as const) {
    const cloud = stubCloudApi();
    await runCliCapture(['connect', 'cloud', '--platform', 'android', '--json'], {
      env: adcEnv(plugin),
    });
    offered.push(JSON.parse(String(cloud.mock.calls[0]?.[1].body)).accepts);
  }

  expect(offered).toEqual([
    ['agent-device-daemon'],
    ['agent-device-daemon', { kind: 'plugin', plugin: '@agent-device/adc' }],
  ]);
});

test.each([
  { device: 'android-phone', target: 'mobile' },
  { device: 'android-tv', target: 'tv' },
] as const)(
  'connects an $device through an isolated ADC daemon and keeps its credentials private',
  async ({ device, target }) => {
    const env = adcEnv('installed');
    const location = locationOf(env);
    const cloud = stubCloudApi();
    cloud.mockResolvedValueOnce(Response.json(adcSession(target), { status: 201 }));
    const browser = vi.spyOn(browserLaunch, 'openUrlInBrowser').mockResolvedValue(true);

    const connected = await runCliCapture(
      [...connectAdc, '--device', device, '--os', 'Android 14', '--show-viewer'],
      { env },
    );

    expect(connected.code, connected.stdout).toBeNull();
    expect(JSON.parse(String(cloud.mock.calls[0]?.[1].body))).toMatchObject({
      vendor: 'adc',
      device,
      os: 'Android 14',
    });
    const allocation = connected.calls.find(({ command }) => command === 'lease_allocate');
    expect(allocation?.meta).toMatchObject({
      leaseProvider: 'adc',
      leaseBackend: 'android-instance',
    });
    expect(allocation?.flags?.target).toBe(target);
    expect(allocation?.flags?.device).toBeUndefined();
    expect(allocation?.flags?.osVersion).toBeUndefined();
    // ADC reads text size, so the readiness check never falls back to a snapshot.
    expect(connected.calls.map(({ command }) => command)).not.toContain('snapshot');
    expect(browser).toHaveBeenCalledExactlyOnceWith(viewerUrl);
    const attachmentFile = cloudAttachmentPath(location);
    expect(fs.statSync(attachmentFile).mode & 0o077).toBe(0);
    for (const secret of [leaseToken, viewerCredential, viewerUrl]) {
      expect(connected.stdout + connected.stderr).not.toContain(secret);
      expect(
        savedFiles(location.stateDir).filter((file) =>
          fs.readFileSync(file, 'utf8').includes(secret),
        ),
      ).toEqual(secret === leaseToken ? [attachmentFile] : []);
    }

    const state = readRemoteConnectionState(location)!;
    const attached = await bindCloudAttachment({
      location,
      session: state.cloudSession!,
      host: createTestHostEnvironment({ env }),
      flags: { help: false, json: true, version: false },
    });
    for (const name of ADC_CREDENTIAL_VARIABLES) expect(attached.host.env).not.toHaveProperty(name);
    const stateDir = resolveDaemonPaths(attached.daemonStateDir).baseDir;
    const host = createTestHostEnvironment({
      env: { ...attached.host.env, AGENT_DEVICE_STATE_DIR: stateDir },
    });
    const daemon = bindHostedDaemon(host, stateDir);
    for (const name of ADC_CREDENTIAL_VARIABLES) expect(daemon.host.env).not.toHaveProperty(name);
    // ADC keeps an idle booked device, so the lease lasts until the booking deadline.
    expect(daemon.leaseEndsAt).toBe(Date.parse(hostedDevice.deadlineAt));
    expect(daemon.hostedAttachment).toMatchObject({
      plugin: '@agent-device/adc',
      input: {
        platform: 'android',
        token: leaseToken,
        data: { target, apiUrl, adbWebSocketUrl },
      },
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
    expect(providers).toEqual(['adc']);

    const disconnected = await runCliCapture(['disconnect', '--json'], { env });
    expect(disconnected.code, disconnected.stdout).toBeNull();
    expect(cloud.mock.calls.at(-1)?.[1].method).toBe('DELETE');
    expect(fs.existsSync(attachmentFile)).toBe(false);
  },
);

test('the booked ADC runtime refuses a provider OS version', async () => {
  const env = adcEnv('installed');
  const broker = stubCloudApi();
  broker.mockResolvedValueOnce(Response.json(adcSession('mobile'), { status: 201 }));
  const result = await runCliCapture([...connectAdc, '--provider-os-version', '14'], {
    env,
    sendToDaemon: attachmentDaemon(env),
  });
  expect(result.code, result.stdout).toBe(1);
  expect(JSON.parse(result.stdout).error).toMatchObject({
    code: 'INVALID_ARGS',
    details: { provider: 'adc', flags: ['--provider-os-version'], stage: 'lease' },
  });
});
