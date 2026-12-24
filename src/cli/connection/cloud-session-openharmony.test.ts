import { expect, test } from 'vitest';
import { readCloudSessionRequest } from './cloud-session-api.ts';

test('requests the ADC OpenHarmony profile with its own OS version', () => {
  const request = readCloudSessionRequest(
    {
      help: false,
      json: false,
      version: false,
      vendor: 'adc',
      platform: 'harmonyos',
      device: 'openharmony-phone',
      osVersion: '7.0',
      needs: 'device-eu',
    },
    [{ kind: 'plugin', plugin: '@agent-device/adc' }],
  );
  expect(request).toMatchObject({
    platform: 'harmonyos',
    device: 'openharmony-phone',
    vendor: 'adc',
    os: 'OpenHarmony 7.0',
    needs: ['device-eu'],
  });
});
