import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import {
  listPhysicalAppleDevices,
  parseXctracePhysicalAppleDevices,
} from './physical-inventory.ts';
import { commandResult, createInventoryHost, inventoryScope } from './inventory.fixtures.ts';
import { createLocalAppleToolProvider, withAppleToolProvider } from './core/tool-provider.ts';

const listUsbmuxDeviceUdids = vi.hoisted(() => vi.fn());
vi.mock('./core/runner-client.ts', () => ({ listUsbmuxDeviceUdids }));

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

const PHONE_RECORD = {
  name: 'My iPhone',
  hardwareProperties: { platform: 'iOS', productType: 'iPhone16,2', udid: 'phone-1' },
};

type Scenario = {
  devicectl?: () => ReturnType<typeof commandResult>;
  records?: unknown;
  usbmux?: (signal: AbortSignal) => Promise<string[] | undefined>;
  xctrace?: string;
  signal?: AbortSignal;
};

/** What discovery lists and reports, and how often it starts each native tool. */
async function discover(scenario: Scenario = {}) {
  const launches = { devicectl: 0, xctrace: 0 };
  const reports: string[] = [];
  listUsbmuxDeviceUdids.mockImplementation(scenario.usbmux ?? (async () => []));
  const signal = scenario.signal ?? inventoryScope.signal;
  const host = createInventoryHost({
    run: async (request, toolSignal) => {
      assert.equal(toolSignal, signal);
      if (request.tool === 'devicectl') {
        launches.devicectl += 1;
        return scenario.devicectl?.() ?? commandResult();
      }
      assert.equal(request.tool, 'xctrace');
      // The request bounds this call: a shorter limit could drop a phone that is slow to describe.
      assert.equal(request.timeoutMs, undefined);
      launches.xctrace += 1;
      return commandResult(
        scenario.xctrace ?? '== Devices ==\nMy iPhone [phone-1]\nApple TV [tv-1]',
      );
    },
    createTemporaryTextFile: async () => ({
      path: '/tmp/devices.json',
      writeText: async () => {},
      readText: async () =>
        JSON.stringify({
          result: { devices: 'records' in scenario ? scenario.records : [PHONE_RECORD] },
        }),
      [Symbol.asyncDispose]: async () => undefined,
    }),
  });
  const devices = await listPhysicalAppleDevices(host, {
    ...inventoryScope,
    signal,
    progress: { report: (update) => reports.push(update.message) },
  }).then(
    (found) => found.map((device) => `${device.id} ${device.iosPhysicalDeviceBackend}`),
    (error: unknown) => error,
  );
  return { devices, launches, reports };
}

const SKIPPED = { devicectl: 1, xctrace: 0 };
const FELL_BACK = { devicectl: 1, xctrace: 1 };

test.each<[string, Scenario]>([
  ['usbmuxd lists nothing', {}],
  ['usbmuxd lists only what devicectl returned', { usbmux: async () => ['phone-1'] }],
  [
    'devicectl also returns a device of another family',
    { records: [PHONE_RECORD, { hardwareProperties: { platform: 'watchOS' } }] },
  ],
  [
    'devicectl names that family only in `properties`',
    { records: [PHONE_RECORD, { properties: { hardware: { platform: 'watchOS' } } }] },
  ],
])('physical inventory does not start xctrace when %s', async (_name, scenario) => {
  const found = await discover(scenario);
  assert.deepEqual(found, { devices: ['phone-1 coredevice'], launches: SKIPPED, reports: [] });
});

test.each<[string, Scenario]>([
  ['usbmuxd lists another device', { usbmux: async () => ['phone-1', 'tv-1'] }],
  ['usbmuxd does not answer with a list', { usbmux: async () => undefined }],
  [
    'usbmuxd cannot be read',
    {
      usbmux: async () => {
        throw new Error('connect ENOENT /var/run/usbmuxd');
      },
    },
  ],
  ['a record is not an object', { records: [42, null, PHONE_RECORD] }],
  ['a record has a mistyped value', { records: [{ name: 3 }, PHONE_RECORD] }],
  [
    'a supported record names no device',
    { records: [{ hardwareProperties: { platform: 'iOS' } }, PHONE_RECORD] },
  ],
  ['a record names no family', { records: [{ identifier: 'device-1' }, PHONE_RECORD] }],
])('physical inventory keeps valid records and asks xctrace when %s', async (_name, scenario) => {
  const found = await discover(scenario);
  assert.deepEqual(found, {
    devices: ['phone-1 coredevice', 'tv-1 xctest'],
    launches: FELL_BACK,
    reports: [],
  });
});

test.each<[string, Scenario]>([
  ['exits non-zero', { devicectl: () => commandResult('', 'failed', 1) }],
  [
    'cannot start',
    {
      devicectl: () => {
        throw new Error('CoreDevice unavailable');
      },
    },
  ],
  ['writes no device list', { records: {} }],
  ['writes a null device list', { records: null }],
])('physical inventory falls back to xctrace when devicectl %s', async (_name, scenario) => {
  const found = await discover(scenario);
  assert.deepEqual(found.devices, ['phone-1 xctest', 'tv-1 xctest']);
  assert.deepEqual(found.launches, FELL_BACK);
});

test('physical inventory reports a connected device that nothing describes', async () => {
  const found = await discover({
    usbmux: async () => ['phone-1', 'phone-2'],
    xctrace: '== Devices ==',
  });
  assert.deepEqual(found.devices, ['phone-1 coredevice']);
  assert.equal(found.reports.length, 1);
  assert.match(found.reports[0]!, /phone-2 is not listed.*trust this Mac/);
});

test('physical inventory does not ask the local usbmuxd about a scoped provider', async () => {
  const usbmux = vi.fn(async () => []);
  const found = await withAppleToolProvider(createLocalAppleToolProvider(), () =>
    discover({ usbmux }),
  );
  assert.equal(usbmux.mock.calls.length, 0);
  assert.deepEqual(found.launches, FELL_BACK);
});

test('physical inventory stops on cancellation instead of falling back', async () => {
  const controller = new AbortController();
  const reason = new Error('inventory cancelled');
  const found = await discover({
    signal: controller.signal,
    usbmux: async (signal) => {
      controller.abort(reason);
      assert.equal(signal.aborted, true);
      throw new Error('socket closed');
    },
  });
  assert.equal(found.devices, reason);
  assert.deepEqual(found.launches, SKIPPED);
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
