import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  listPhysicalAppleDevices,
  parseXctracePhysicalAppleDevices,
} from './physical-inventory.ts';
import { commandResult, createInventoryHost, inventoryScope } from './inventory.fixtures.ts';

test('xctrace parser accepts Apple devices only from the online Devices section', () => {
  assert.deepEqual(
    parseXctracePhysicalAppleDevices(
      [
        '== Devices ==',
        'My iPhone [phone-1]',
        'Living Room Apple TV (18.0) (tv-1)',
        'Studio Mac [mac-1]',
        '== Devices Offline ==',
        'Offline iPhone [offline-1]',
        '== Simulators ==',
        'iPhone 16 (18.0) (sim-1)',
      ].join('\n'),
    ).map((device) => [device.id, device.target, device.appleOs]),
    [
      ['phone-1', 'mobile', 'ios'],
      ['tv-1', 'tv', 'tvos'],
    ],
  );
});

test('xctrace parser reports the OS version printed beside a physical device', () => {
  const [device] = parseXctracePhysicalAppleDevices(
    [
      '== Devices ==',
      'Oskar’s Mac Mini (A80D8E51-93C6-5832-A2EC-FAF18C7F6B6C)',
      'Oskar’s iPhone (18.6) (00008110-001A2B3C4D5E801E)',
    ].join('\n'),
  );
  assert.equal(device?.id, '00008110-001A2B3C4D5E801E');
  assert.equal(device?.osVersion, '18.6');
  assert.equal(device?.model, undefined);
});

type ToolAnswer = ReturnType<typeof commandResult> | Error;

/** The devices found when `devicectl` lists `phone-1`, and how often each native tool started. */
async function discover(
  options: {
    devicectl?: ToolAnswer;
    payload?: string;
    usbmux?: (signal?: AbortSignal) => Promise<readonly string[]>;
    signal?: AbortSignal;
  } = {},
) {
  const launches = { devicectl: 0, xctrace: 0 };
  const xctraceTimeouts: Array<number | undefined> = [];
  let disposed = 0;
  const host = createInventoryHost({
    run: async (request) => {
      if (request.tool === 'devicectl') {
        launches.devicectl += 1;
        const answer = options.devicectl ?? commandResult();
        if (answer instanceof Error) throw answer;
        return answer;
      }
      assert.equal(request.tool, 'xctrace');
      launches.xctrace += 1;
      xctraceTimeouts.push(request.timeoutMs);
      return commandResult('== Devices ==\nMy iPhone [phone-1]\nApple TV [tv-1]');
    },
    listUsbmuxDeviceUdids: options.usbmux ?? (async () => []),
    createTemporaryTextFile: async () => ({
      path: '/tmp/devices.json',
      writeText: async () => {},
      readText: async () => options.payload ?? DEVICECTL_PAYLOAD,
      [Symbol.asyncDispose]: async () => {
        disposed += 1;
      },
    }),
  });
  const scope = { ...inventoryScope, signal: options.signal ?? inventoryScope.signal };
  let devices: unknown;
  let failure: unknown;
  try {
    const found = await listPhysicalAppleDevices(host, scope);
    devices = found.map((device) => [device.id, device.iosPhysicalDeviceBackend]);
  } catch (error) {
    failure = error;
  }
  return { devices, failure, launches, xctraceTimeouts, disposed };
}

const DEVICECTL_PAYLOAD = JSON.stringify({
  result: {
    devices: [
      {
        name: 'My iPhone',
        hardwareProperties: { platform: 'iOS', productType: 'iPhone16,2', udid: 'phone-1' },
      },
    ],
  },
});

test.each([
  ['lists nothing', []],
  ['lists only what devicectl returned', ['phone-1']],
])('physical inventory does not start xctrace when usbmuxd %s', async (_name, udids) => {
  const found = await discover({ usbmux: async () => udids });

  assert.deepEqual(found.devices, [['phone-1', 'coredevice']]);
  assert.deepEqual(found.launches, { devicectl: 1, xctrace: 0 });
  assert.equal(found.disposed, 1);
});

test('physical inventory asks xctrace about a device only usbmuxd lists', async () => {
  const found = await discover({ usbmux: async () => ['phone-1', 'tv-1'] });

  assert.deepEqual(found.devices, [
    ['phone-1', 'coredevice'],
    ['tv-1', 'xctest'],
  ]);
  assert.deepEqual(found.launches, { devicectl: 1, xctrace: 1 });
  assert.ok(found.xctraceTimeouts[0]);
});

test.each<[string, Parameters<typeof discover>[0]]>([
  ['exits non-zero', { devicectl: commandResult('', 'failed', 1) }],
  ['cannot start', { devicectl: new Error('CoreDevice unavailable') }],
  ['writes unreadable JSON', { payload: 'not json' }],
  ['writes no device list', { payload: '{}' }],
])('physical inventory falls back to xctrace when devicectl %s', async (_name, options) => {
  const found = await discover(options);

  assert.deepEqual(found.devices, [
    ['phone-1', 'xctest'],
    ['tv-1', 'xctest'],
  ]);
  assert.deepEqual(found.launches, { devicectl: 1, xctrace: 1 });
});

test('physical inventory takes a failed usbmuxd read for unknown, not for no devices', async () => {
  const found = await discover({
    usbmux: async () => {
      throw new Error('connect ENOENT /var/run/usbmuxd');
    },
  });

  assert.deepEqual(found.devices, [
    ['phone-1', 'coredevice'],
    ['tv-1', 'xctest'],
  ]);
  assert.deepEqual(found.launches, { devicectl: 1, xctrace: 1 });
});

test('physical inventory stops on cancellation instead of falling back', async () => {
  const controller = new AbortController();
  const reason = new Error('inventory cancelled');
  const found = await discover({
    signal: controller.signal,
    usbmux: async (signal) => {
      controller.abort(reason);
      assert.equal(signal?.aborted, true);
      throw new Error('socket closed');
    },
  });

  assert.equal(found.failure, reason);
  assert.deepEqual(found.launches, { devicectl: 1, xctrace: 0 });
});

test('physical inventory preserves request cancellation instead of failing soft', async () => {
  const controller = new AbortController();
  const reason = new Error('inventory cancelled');
  const requestScope = { ...inventoryScope, signal: controller.signal };
  const host = createInventoryHost({
    run: async () => {
      controller.abort(reason);
      throw reason;
    },
    createTemporaryTextFile: async () => ({
      path: '/tmp/devices.json',
      readText: async () => '{}',
      writeText: async () => {},
      [Symbol.asyncDispose]: async () => undefined,
    }),
  });

  await assert.rejects(listPhysicalAppleDevices(host, requestScope), reason);
});
