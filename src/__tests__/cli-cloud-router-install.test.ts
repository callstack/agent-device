import { afterEach, expect, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { installRouterPackage } from '../cli/connection/device-router-plugins.fixtures.ts';
import { runCliCapture } from './cli-capture.ts';
import { cloudEnv, connectArgs, hostedDevice, stubCloudApi } from './cli-cloud-session.fixtures.ts';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const original = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return {
    ...original,
    runCmd: vi.fn((command: string, argv: readonly string[], options?: { cwd?: string }) =>
      command === 'npm'
        ? installRouterPackage(command, argv, options)
        : original.runCmd(command, argv, options),
    ),
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('connect cloud on an empty plugin store installs the router and offers its vendors', async () => {
  const env = { ...cloudEnv(), AGENT_DEVICE_HOME: mkdtempForTestSync('router-install-home-') };
  // An unadvertised transport makes the client release the booking right after the request.
  const fetchMock = stubCloudApi({ ...hostedDevice, transport: 'future-transport' });
  const connect = await runCliCapture(connectArgs, { env });

  expect(connect.stderr).toContain(
    'Installing DeviceRouter vendor plugins (@agent-device/router@nightly-0.22)...',
  );
  expect(JSON.parse(connect.stdout).error.details.reason).toBe('cloud_transport_unsupported');
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1].body)).accepts).toEqual([
    'agent-device-daemon',
    { kind: 'plugin', plugin: '@agent-device/adc' },
    { kind: 'plugin', plugin: '@agent-device/limrun' },
    { kind: 'plugin', plugin: '@agent-device/revyl' },
    { kind: 'plugin', plugin: '@run-cloud/agent-device' },
  ]);
});
