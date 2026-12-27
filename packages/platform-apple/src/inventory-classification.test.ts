import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  isAppleProductType,
  isSupportedAppleDevicectlDevice,
  mapDevicectlAppleDevice,
  type DevicectlAppleDevice,
  resolveAppleOs,
  resolveAppleTargetFromDevicectlDevice,
} from './inventory-classification.ts';

function mappedDevice(record: DevicectlAppleDevice) {
  const result = mapDevicectlAppleDevice(record);
  return result.kind === 'device' ? result.device : null;
}

test('devicectl classification recognizes Apple families without relying on a device name', () => {
  assert.equal(isAppleProductType('iPhone16,2'), true);
  assert.equal(isAppleProductType('AppleTV11,1'), true);
  assert.equal(isAppleProductType('RealityDevice14,1'), true);
  assert.equal(isAppleProductType('Pixel 9'), false);
  assert.equal(
    isSupportedAppleDevicectlDevice({
      hardwareProperties: { productType: 'AppleTV11,1' },
      deviceProperties: { name: 'Living Room' },
    }),
    true,
  );
});

test('devicectl classification resolves tvOS, iPadOS, and visionOS vocabulary', () => {
  assert.equal(
    resolveAppleTargetFromDevicectlDevice({
      hardwareProperties: { platform: 'tvOS' },
    }),
    'tv',
  );
  assert.equal(resolveAppleOs('mobile', ['iPad16,3']), 'ipados');
  assert.equal(resolveAppleOs('mobile', ['visionOS 2.0']), 'visionos');
});

test('devicectl records map to normalized physical Apple devices', () => {
  assert.deepEqual(
    mappedDevice({
      name: 'Living Room',
      hardwareProperties: {
        platform: 'tvOS',
        productType: 'AppleTV11,1',
        udid: 'tv-1',
      },
    }),
    {
      platform: 'apple',
      id: 'tv-1',
      name: 'Living Room',
      kind: 'device',
      target: 'tv',
      appleOs: 'tvos',
      iosPhysicalDeviceBackend: 'coredevice',
      booted: true,
    },
  );
  assert.equal(
    mappedDevice({
      identifier: 'android-1',
      hardwareProperties: { platform: 'Android' },
    }),
    null,
  );
});

test('devicectl records report a paired device CoreDevice cannot reach as not booted', () => {
  const record = (tunnelState?: string) => ({
    hardwareProperties: { platform: 'iOS', productType: 'iPhone18,1', udid: 'phone-1' },
    ...(tunnelState === undefined ? {} : { connectionProperties: { tunnelState } }),
  });
  assert.equal(mappedDevice(record('unavailable'))?.booted, false);
  assert.equal(mappedDevice(record('Unavailable'))?.booted, false);
  // CoreDevice opens a tunnel on demand, so an idle device it can reach is still usable.
  assert.equal(mappedDevice(record('disconnected'))?.booted, true);
  assert.equal(mappedDevice(record('connected'))?.booted, true);
  assert.equal(mappedDevice(record())?.booted, true);
  // devicectl JSON is not validated at runtime, so a malformed state must not break the listing.
  assert.equal(
    mappedDevice({
      hardwareProperties: { platform: 'iOS', productType: 'iPhone18,1', udid: 'phone-1' },
      connectionProperties: { tunnelState: 3 as unknown as string },
    })?.booted,
    true,
  );
});

test('devicectl records report the marketing model and OS version', () => {
  const devicectlRecord = {
    identifier: '3F1DAD0D-212F-44F2-B41E-C390F96140BE',
    hardwareProperties: {
      deviceType: 'iPhone',
      marketingName: 'iPhone 17 Pro',
      platform: 'iOS',
      productType: 'iPhone18,1',
      udid: '00008150-000A1C2E3F40001E',
    },
    deviceProperties: {
      bootState: 'booted',
      name: 'Oskar iPhone',
      osBuildUpdate: '23F77',
      osVersionNumber: '26.5',
    },
    connectionProperties: { pairingState: 'paired', tunnelState: 'connected' },
  };
  const device = mappedDevice(devicectlRecord);
  assert.equal(device?.name, 'Oskar iPhone');
  assert.equal(device?.model, 'iPhone 17 Pro');
  assert.equal(device?.osVersion, '26.5');
});

test('devicectl records that carry only `properties` map like the deprecated form', () => {
  const hardwareProperties = {
    marketingName: 'iPad Pro',
    platform: 'iOS',
    productType: 'iPad16,3',
    udid: '00000000-0000000000000001',
  };
  const device = mappedDevice({
    properties: {
      connection: { state: 'unavailable' },
      hardware: hardwareProperties,
      software: { osVersionNumber: { stringValue: '27.3' } },
      state: { name: 'Test tablet' },
    },
  });
  assert.equal(device?.name, 'Test tablet');
  assert.equal(device?.booted, false);
  assert.deepEqual(
    device,
    mappedDevice({
      hardwareProperties,
      deviceProperties: { name: 'Test tablet', osVersionNumber: '27.3' },
      connectionProperties: { tunnelState: 'unavailable' },
    }),
  );
  const family = (deviceType: string) =>
    mappedDevice({
      identifier: 'device-1',
      properties: { hardware: { deviceType, productType: 'unknown' } },
    })?.appleOs;
  assert.deepEqual(['iPhone', 'iPad', 'appleTV', 'unknown'].map(family), [
    'ios',
    'ipados',
    'tvos',
    undefined,
  ]);
});

test('devicectl records drop only a known simulator', () => {
  const hardware = { platform: 'iOS', productType: 'iPhone18,1', udid: 'device-1' };
  const kept = (deprecated?: string, current?: string) =>
    mappedDevice({
      hardwareProperties: { ...hardware, ...(deprecated ? { reality: deprecated } : {}) },
      properties: { hardware: { ...hardware, reality: current } },
    }) !== null;

  assert.equal(kept('simulated'), false);
  assert.equal(kept(undefined, 'simulated'), false);
  assert.equal(kept('physical'), true);
  assert.equal(kept('unknown'), true);
  assert.equal(kept('physical', 'simulated'), true);
  assert.equal(kept(), true);
});

test('devicectl records without a listed device say whether one may be hidden', () => {
  const kind = (record: DevicectlAppleDevice) => mapDevicectlAppleDevice(record).kind;
  assert.equal(kind({ hardwareProperties: { platform: 'watchOS' } }), 'other');
  assert.equal(kind({ hardwareProperties: { platform: 'iOS', reality: 'simulated' } }), 'other');
  assert.equal(kind({ identifier: 'device-1' }), 'unknown');
  assert.equal(kind({ hardwareProperties: { platform: 'iOS' } }), 'unknown');
});
