import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parseDevicectlDevice } from '../devicectl-device.ts';

const IDENTIFIER = '11111111-2222-4333-8444-555555555555';

const LEGACY_SECTIONS = {
  connectionProperties: {
    transportType: 'localNetwork',
    tunnelIPAddress: 'fd00::1',
    tunnelState: 'disconnected',
  },
  deviceProperties: {
    bootState: 'booted',
    ddiServicesAvailable: false,
    developerModeStatus: 'enabled',
    name: 'Legacy phone',
    osVersionNumber: '26.0',
  },
  hardwareProperties: {
    deviceType: 'iPhone',
    marketingName: 'iPhone 17 Pro',
    platform: 'iOS',
    productType: 'iPhone18,1',
    udid: '00000000-0000000000000001',
  },
};

const CURRENT_SECTION = {
  properties: {
    connection: {
      state: 'connected',
      transportType: 'wired',
      tunnelIPAddressString: 'fd00::2',
    },
    hardware: {
      deviceType: 'iPhone',
      marketingName: 'iPhone 17 Pro',
      platform: 'iOS',
      productType: 'iPhone18,1',
      udid: '00000000-0000000000000001',
    },
    software: { osVersionNumber: { components: [27, 3, 0, 0, 0], stringValue: '27.3' } },
    state: {
      bootState: 'booted',
      developerModeStatus: { enabled: { mode: 1 } },
      name: 'Current phone',
    },
  },
};

const CURRENT_FACTS = {
  identifier: IDENTIFIER,
  udid: '00000000-0000000000000001',
  name: 'Current phone',
  platform: 'iOS',
  productType: 'iPhone18,1',
  deviceType: 'iPhone',
  marketingName: 'iPhone 17 Pro',
  osVersion: '27.3',
  transportType: 'wired',
  tunnelState: 'connected',
  tunnelIp: 'fd00::2',
  bootState: 'booted',
  developerModeStatus: 'enabled',
};

test('a record with only the legacy sections is read whole', () => {
  assert.deepEqual(parseDevicectlDevice({ identifier: IDENTIFIER, ...LEGACY_SECTIONS }), {
    ...CURRENT_FACTS,
    name: 'Legacy phone',
    osVersion: '26.0',
    transportType: 'localNetwork',
    tunnelState: 'disconnected',
    tunnelIp: 'fd00::1',
    developerDiskImageServicesAvailable: false,
  });
});

test('a record with only `properties` leaves the disk image answer absent', () => {
  assert.deepEqual(
    parseDevicectlDevice({ identifier: IDENTIFIER, ...CURRENT_SECTION }),
    CURRENT_FACTS,
  );
});

test('`properties` wins when a record carries both forms', () => {
  assert.deepEqual(
    parseDevicectlDevice({ identifier: IDENTIFIER, ...LEGACY_SECTIONS, ...CURRENT_SECTION }),
    { ...CURRENT_FACTS, developerDiskImageServicesAvailable: false },
  );
});

test('a field `properties` does not carry falls back on its own', () => {
  // devicectl 629.3 ships `properties` without the connection state or the platform.
  const device = parseDevicectlDevice({
    ...LEGACY_SECTIONS,
    properties: { connection: { transportType: 'wired' }, hardware: { productType: 'iPhone18,1' } },
  });
  assert.equal(device.transportType, 'wired');
  assert.equal(device.tunnelState, 'disconnected');
  assert.equal(device.platform, 'iOS');
});

test('malformed values and records report nothing', () => {
  assert.deepEqual(parseDevicectlDevice(null), {});
  assert.deepEqual(parseDevicectlDevice('phone'), {});
  assert.deepEqual(
    parseDevicectlDevice({
      deviceProperties: { ddiServicesAvailable: 'yes', developerModeStatus: {}, name: ' ' },
      properties: { connection: null, state: { developerModeStatus: {}, name: 3 } },
    }),
    {},
  );
});
