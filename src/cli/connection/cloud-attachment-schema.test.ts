import { expect, test } from 'vitest';
import { parseCloudAttachment } from './cloud-attachment-schema.ts';

const daemon = {
  kind: 'agent-device-daemon',
  daemonBaseUrl: 'https://daemon.example/device',
  daemonAuthToken: 'scoped-daemon-token',
};

test('a daemon attachment without the leasing field parses with no leasing', () => {
  const parsed = parseCloudAttachment(daemon);
  expect(parsed).toEqual(daemon);
  expect(parsed).not.toHaveProperty('leasing');
});

test('a daemon attachment that names a proxy front keeps the leasing field', () => {
  expect(parseCloudAttachment({ ...daemon, leasing: 'proxy-front' })).toEqual({
    ...daemon,
    leasing: 'proxy-front',
  });
});

test('a daemon attachment with an unknown leasing value is refused', () => {
  expect(parseCloudAttachment({ ...daemon, leasing: 'everything' })).toBeUndefined();
  expect(parseCloudAttachment({ ...daemon, leasing: '' })).toBeUndefined();
});

test('keeps the Router spelling of a mixed-case ADC lease UUID', () => {
  const attachment = {
    kind: 'adc',
    platform: 'android',
    target: 'tv',
    apiUrl: 'https://api.agentdevicecloud.xyz',
    token: 'adc_lease.adb.fixture',
    adbWebSocketUrl:
      'wss://api.agentdevicecloud.xyz/v2/leases/A0000000-0000-4000-B000-00000000000f/adb',
  };
  expect(parseCloudAttachment(attachment, 'adc')).toEqual(attachment);
});

test.each([
  { platform: 'ios' },
  { target: 'desktop' },
  { kind: 'limrun' },
  { token: 'workspace-key' },
  { adbWebSocketUrl: 'wss://other.example/v2/leases/a0000000-0000-4000-8000-000000000001/adb' },
])('rejects an invalid ADC attachment %o', (change) => {
  const attachment = {
    kind: 'adc',
    platform: 'android',
    target: 'tv',
    apiUrl: 'https://api.agentdevicecloud.xyz',
    token: 'adc_lease.adb.fixture',
    adbWebSocketUrl:
      'wss://api.agentdevicecloud.xyz/v2/leases/a0000000-0000-4000-8000-000000000001/adb',
  };
  expect(parseCloudAttachment({ ...attachment, ...change }, 'adc')).toBeUndefined();
});
