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

const adc = {
  kind: 'adc',
  platform: 'android',
  target: 'tv',
  apiUrl: 'https://api.adc.example',
  adbWebSocketUrl: 'wss://api.adc.example/v2/leases/lease/adb',
  token: 'scoped-lease-token',
};

test('an ADC attachment keeps its form factor and scoped access', () => {
  expect(parseCloudAttachment(adc)).toEqual(adc);
});

test.each([
  { platform: 'ios' },
  { target: 'desktop' },
  { token: ' ' },
  { adbWebSocketUrl: 'wss://other.example/v2/leases/lease/adb' },
])('an ADC attachment with %o is refused', (invalid) => {
  expect(parseCloudAttachment({ ...adc, ...invalid })).toBeUndefined();
});
