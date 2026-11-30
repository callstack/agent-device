import { afterEach, expect, test, vi } from 'vitest';
import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { bindCloudAttachment, bindHostedDaemon } from '../cli/connection/cloud-attachment.ts';
import { runCliCapture } from './cli-capture.ts';
import { cloudEnv, hostedDevice, locationOf, stubCloudApi } from './cli-cloud-session.fixtures.ts';

vi.mock('@agent-device/plugins/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/plugins/store')>()),
  storePluginCandidates: async (env: NodeJS.ProcessEnv) =>
    env.TEST_ADC_ABSENT
      ? []
      : [
          {
            package: '@agent-device/adc',
            source: 'store',
            load: async () => (await import('../../packages/provider-adc/src/index.ts')).default(),
          },
        ],
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

test('refuses an explicit ADC booking before billing when its plugin is missing', async () => {
  const env = {
    ...cloudEnv(),
    AGENT_DEVICE_HOME: mkdtempForTestSync('missing-adc-'),
    TEST_ADC_ABSENT: '1',
  };
  const broker = stubCloudApi();
  const result = await runCliCapture(
    ['connect', 'cloud', '--platform', 'android', '--vendor', 'adc', '--json'],
    { env },
  );
  expect(result.code).toBe(1);
  expect(result.stdout + result.stderr).toContain('cloud_adc_plugin_required');
  expect(broker).not.toHaveBeenCalled();
});

test.each([
  ['android-phone', 'mobile'],
  ['android-tv', 'tv'],
] as const)(
  'books %s and binds its scoped credential and target to its own daemon',
  async (device, target) => {
    const env = {
      ...cloudEnv(),
      AGENT_DEVICE_HOME: mkdtempForTestSync('cloud-adc-'),
      ADC_API_KEY: 'ambient-workspace-key',
    };
    const location = locationOf(env);
    const apiUrl = 'https://api.agentdevicecloud.xyz';
    const attach = {
      kind: 'adc',
      platform: 'android',
      target,
      apiUrl,
      token: 'adc_lease.adb.fixture',
      adbWebSocketUrl: 'wss://api.agentdevicecloud.xyz/v2/leases/' + hostedDevice.id + '/adb',
    };
    const broker = stubCloudApi();
    broker.mockResolvedValueOnce(
      Response.json(
        { ...hostedDevice, vendor: 'adc', transport: 'adc', platform: 'android', attach },
        { status: 201 },
      ),
    );
    const connected = await runCliCapture(
      [
        'connect',
        'cloud',
        '--vendor',
        'adc',
        '--platform',
        'android',
        '--device',
        device,
        '--json',
      ],
      { env },
    );
    expect(connected.code, connected.stderr || connected.stdout).toBeNull();
    const create = JSON.parse(String(broker.mock.calls[0]?.[1].body));
    expect(create).toMatchObject({ device, accepts: ['agent-device-daemon', 'adc'] });
    expect(connected.stdout + connected.stderr).not.toContain(attach.token);
    const state = readRemoteConnectionState(location)!;
    expect(state).toMatchObject({
      target,
      leaseProvider: 'adc',
      cloudSession: { transport: 'adc' },
    });
    const host = createTestHostEnvironment({ env });
    const bound = await bindCloudAttachment({
      host,
      location,
      session: state.cloudSession!,
      flags: { help: false, version: false, json: true },
    });
    expect(bound.host.env.ADC_API_KEY).toBeUndefined();
    expect(bound.host.env.ADC_LEASE_TOKEN).toBeUndefined();
    const daemon = bindHostedDaemon(bound.host, bound.daemonStateDir!);
    expect(daemon.host.env).toMatchObject({
      ADC_API_KEY: undefined,
      ADC_LEASE_TOKEN: attach.token,
      ADC_ADB_WEBSOCKET_URL: attach.adbWebSocketUrl,
    });
    const released = await runCliCapture(['disconnect', '--json'], { env });
    expect(released.code, released.stderr || released.stdout).toBeNull();
    expect(broker.mock.calls.some(([, options]) => options.method === 'DELETE')).toBe(true);
    expect(readRemoteConnectionState(location)).toBeNull();
  },
);
