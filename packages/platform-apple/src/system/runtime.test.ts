import { expect, test, vi } from 'vitest';
import { INTERACTOR_OPERATIONS } from '@agent-device/contracts/interactor-operation-catalog';
import type { Interactor } from '@agent-device/contracts/interactor-types';
import { runtimeSubjectFact } from '@agent-device/contracts/platform-runtime';
import { hostAppDevice, type AppleOS, type DeviceInfo } from '@agent-device/kernel/device';
import { appleSystemFacts, createAppleSystemOperations } from './runtime.ts';

function appleDevice(
  appleOs: AppleOS,
  kind: DeviceInfo['kind'],
  overrides: Partial<DeviceInfo> = {},
): DeviceInfo {
  return {
    platform: 'apple',
    appleOs,
    id: `${appleOs}-${kind}`,
    name: `${appleOs} ${kind}`,
    kind,
    booted: true,
    ...overrides,
  };
}

/**
 * The R55 parity cell table, restated as facts. The retired admission was the `clipboard`
 * capability bucket (`{ simulator: true, device: true }`) intersected with the Apple plugin's
 * `supportsHostOrSimulatorSurface` closure — `macos || simulator`. Every row below is that
 * verdict, widened by the runner's write on a physical iPhone and iPad. watchOS refuses clipboard in its own leaf (`os/watchos/facts.ts`).
 */
test.each([
  { appleOs: 'ios', kind: 'simulator', read: true, write: true },
  { appleOs: 'ios', kind: 'device', read: false, write: true },
  { appleOs: 'ipados', kind: 'simulator', read: true, write: true },
  { appleOs: 'ipados', kind: 'device', read: false, write: true },
  { appleOs: 'tvos', kind: 'simulator', read: true, write: true },
  { appleOs: 'tvos', kind: 'device', read: false, write: false },
  { appleOs: 'visionos', kind: 'simulator', read: true, write: true },
  { appleOs: 'visionos', kind: 'device', read: false, write: false },
  { appleOs: 'macos', kind: 'device', read: true, write: true },
] as const)(
  'clipboard on an Apple $appleOs $kind reads: $read, writes: $write',
  ({ appleOs, kind, read, write }) => {
    const facts = appleSystemFacts(appleDevice(appleOs, kind));
    expect(facts.readClipboard.available).toBe(read);
    expect(facts.writeClipboard.available).toBe(write);
  },
);

test.each(['ios', 'ipados'] as const)(
  'clipboard read on a physical %s device says how to check the text instead',
  (appleOs) => {
    expect(appleSystemFacts(appleDevice(appleOs, 'device')).readClipboard).toMatchObject({
      available: false,
      reason: 'unsupported-platform-leaf',
      hint: expect.stringContaining('read that field with snapshot'),
    });
  },
);

test('an XCTest-only iPhone refuses both clipboard halves, since nothing can bring its runner forward', () => {
  const facts = appleSystemFacts({
    ...appleDevice('ios', 'device'),
    iosPhysicalDeviceBackend: 'xctest',
  });
  expect(facts.readClipboard).toMatchObject({
    available: false,
    reason: 'unsupported-platform-leaf',
    hint: expect.stringContaining('read that field with snapshot'),
  });
  expect(facts.writeClipboard).toMatchObject({
    available: false,
    reason: 'unsupported-platform-leaf',
    hint: expect.stringContaining('needs CoreDevice'),
  });
});

/**
 * `trigger-app-event` carried no Apple admission closure at all: its retired bucket was
 * `{ simulator, device }` flat, so every leaf with a constructible interactor admits it — macOS
 * included, unlike clipboard.
 */
test.each([
  { appleOs: 'ios', kind: 'simulator', expected: true },
  { appleOs: 'ios', kind: 'device', expected: true },
  { appleOs: 'macos', kind: 'device', expected: true },
  { appleOs: 'tvos', kind: 'simulator', expected: true },
] as const)(
  'trigger-app-event on an Apple $appleOs $kind is available: $expected',
  ({ appleOs, kind, expected }) => {
    expect(appleSystemFacts(appleDevice(appleOs, kind)).triggerAppEvent.available).toBe(expected);
  },
);

test.each([
  { appleOs: 'ios', kind: 'simulator', expected: true },
  { appleOs: 'ios', kind: 'device', expected: true },
  { appleOs: 'ipados', kind: 'simulator', expected: true },
  { appleOs: 'ipados', kind: 'device', expected: false },
  { appleOs: 'tvos', kind: 'simulator', expected: true },
  { appleOs: 'tvos', kind: 'device', expected: false },
  { appleOs: 'visionos', kind: 'simulator', expected: true },
  { appleOs: 'visionos', kind: 'device', expected: false },
  { appleOs: 'macos', kind: 'device', expected: true },
] as const)(
  'settings on an Apple $appleOs $kind is available: $expected',
  ({ appleOs, kind, expected }) => {
    expect(appleSystemFacts(appleDevice(appleOs, kind)).setSetting.available).toBe(expected);
  },
);

test('an iPhone admits only Wi-Fi and airplane writes', () => {
  const { setSetting, readSetting } = appleSystemFacts(
    appleDevice('ios', 'device', { iosPhysicalDeviceBackend: 'coredevice' }),
  );
  expect(runtimeSubjectFact(setSetting, 'wifi').available).toBe(true);
  expect(runtimeSubjectFact(setSetting, 'airplane').available).toBe(true);
  expect(runtimeSubjectFact(setSetting, 'mobile-data').available).toBe(false);
  expect(readSetting.available).toBe(false);
});

test('an XCTest-only iPhone refuses radio settings before dispatch', () => {
  const { setSetting } = appleSystemFacts({
    ...appleDevice('ios', 'device'),
    iosPhysicalDeviceBackend: 'xctest',
  });
  expect(runtimeSubjectFact(setSetting, 'wifi')).toMatchObject({
    available: false,
    reason: 'unsupported-device-backend',
  });
  expect(runtimeSubjectFact(setSetting, 'airplane').available).toBe(false);
});

test('an app device of the Mac refuses the clipboard and host settings, which the whole Mac keeps', () => {
  const mac = appleDevice('macos', 'device');
  const facts = appleSystemFacts(hostAppDevice(mac, 'com.example.app'));
  for (const operation of [facts.readClipboard, facts.writeClipboard, facts.setSetting]) {
    expect(operation).toMatchObject({ available: false, reason: 'unsupported-device-scope' });
  }
  const whole = appleSystemFacts(mac);
  expect(whole.readClipboard.available).toBe(true);
  expect(whole.setSetting.available).toBe(true);
});

/**
 * The read leg is narrower than the write leg on purpose: `simctl ui <device> content_size` answers
 * on an iPhone/iPad simulator and nowhere else, so the macOS host that sets an appearance and the
 * tvOS/visionOS simulators whose content size was never verified all refuse a read their leaf can
 * still perform. This table is the authority behind `settings text-size`'s per-leaf behavior.
 */
test.each([
  { appleOs: 'ios', kind: 'simulator', expected: true },
  { appleOs: 'ios', kind: 'device', expected: false },
  { appleOs: 'ipados', kind: 'simulator', expected: true },
  { appleOs: 'ipados', kind: 'device', expected: false },
  { appleOs: 'tvos', kind: 'simulator', expected: false },
  { appleOs: 'tvos', kind: 'device', expected: false },
  { appleOs: 'visionos', kind: 'simulator', expected: false },
  { appleOs: 'visionos', kind: 'device', expected: false },
  { appleOs: 'macos', kind: 'device', expected: false },
] as const)(
  'reading a setting on an Apple $appleOs $kind is available: $expected',
  ({ appleOs, kind, expected }) => {
    expect(appleSystemFacts(appleDevice(appleOs, kind)).readSetting.available).toBe(expected);
  },
);

test.each([
  {
    appleOs: 'ios',
    kind: 'simulator',
    served: [
      'wifi',
      'location',
      'text-size',
      'locale',
      'timezone',
      'faceid',
      'touchid',
      'reset-keychain',
    ],
    refused: ['animations', 'fingerprint'],
  },
  {
    appleOs: 'ipados',
    kind: 'simulator',
    served: ['appearance', 'text-size', 'locale', 'timezone', 'faceid', 'touchid'],
    refused: ['animations', 'fingerprint'],
  },
  {
    appleOs: 'tvos',
    kind: 'simulator',
    served: ['wifi', 'appearance', 'clear-app-state'],
    refused: ['text-size', 'locale', 'timezone', 'faceid', 'touchid'],
  },
  {
    appleOs: 'macos',
    kind: 'device',
    served: ['appearance', 'permission'],
    refused: ['wifi', 'text-size', 'locale', 'timezone', 'clear-app-state', 'reset-keychain'],
  },
] as const)('an Apple $appleOs $kind serves each setting on its own fact', (row) => {
  const { setSetting } = appleSystemFacts(appleDevice(row.appleOs, row.kind));
  for (const setting of row.served) {
    expect(runtimeSubjectFact(setSetting, setting).available).toBe(true);
  }
  for (const setting of row.refused) {
    expect(runtimeSubjectFact(setSetting, setting)).toMatchObject({
      available: false,
      reason: 'unsupported-platform-leaf',
    });
  }
});

test('a setting outside the handheld simulators names the leaf that serves it', () => {
  const hint = 'Select a booted iPhone or iPad simulator: this setting runs only there.';
  const facts = appleSystemFacts(appleDevice('visionos', 'simulator'));
  expect(facts.readSetting).toMatchObject({ available: false, hint });
  expect(runtimeSubjectFact(facts.setSetting, 'faceid')).toMatchObject({ available: false, hint });
  expect(appleSystemFacts(appleDevice('macos', 'device')).readSetting).toMatchObject({
    available: false,
    hint: expect.stringContaining('The macOS host supports settings appearance'),
  });
});

test('a leaf that can set a setting can be refused the right to read one back', () => {
  // The asymmetry the two-leg split exists for: tvOS keeps `settings wifi on` and loses the read.
  const facts = appleSystemFacts(appleDevice('tvos', 'simulator'));
  expect(facts.setSetting.available).toBe(true);
  expect(facts.readSetting.available).toBe(false);
});

/**
 * `alert`'s retired admission was the host-or-simulator closure widened by the physical
 * iPhone and iPad, which share one runner profile. Every other physical Apple leaf stays closed
 * exactly as `supportsAlertSurface` left it.
 */
test.each([
  { appleOs: 'ios', kind: 'simulator', expected: true },
  { appleOs: 'ios', kind: 'device', expected: true },
  { appleOs: 'ipados', kind: 'simulator', expected: true },
  { appleOs: 'ipados', kind: 'device', expected: true },
  { appleOs: 'tvos', kind: 'simulator', expected: true },
  { appleOs: 'tvos', kind: 'device', expected: false },
  { appleOs: 'visionos', kind: 'simulator', expected: true },
  { appleOs: 'visionos', kind: 'device', expected: false },
  { appleOs: 'macos', kind: 'device', expected: true },
] as const)(
  'alert on an Apple $appleOs $kind is available: $expected',
  ({ appleOs, kind, expected }) => {
    const facts = appleSystemFacts(appleDevice(appleOs, kind));
    // One cell, four legs: an Apple backend that can read a sheet can press its buttons too.
    for (const leg of ['readAlert', 'awaitAlert', 'acceptAlert', 'dismissAlert'] as const) {
      expect(facts[leg].available).toBe(expected);
    }
  },
);

test('a non-simulator, non-device Apple kind is refused by kind, with its own reason', () => {
  const facts = appleSystemFacts(appleDevice('ios', 'emulator'));
  expect(facts.readClipboard).toEqual({
    available: false,
    reason: 'unsupported-device-kind',
    hint: 'clipboard is supported on Apple simulators and the macOS host.',
  });
  expect(facts.setSetting).toEqual({
    available: false,
    reason: 'unsupported-device-kind',
    hint: 'Use an Apple simulator, the macOS host or a USB-connected iPhone for supported settings.',
  });
  expect(facts.readAlert).toEqual({
    available: false,
    reason: 'unsupported-device-kind',
    hint: 'alert is supported on Apple simulators and physical devices.',
  });
});

test('binds the system operations for an admitted cell and none for a refused one', () => {
  const resolve = vi.fn(async () => ({}) as unknown as Interactor);
  const host = { localInteractors: { resolve } };
  const signal = new AbortController().signal;

  const admitted = createAppleSystemOperations({
    host,
    device: appleDevice('ios', 'simulator'),
    signal,
  });
  expect(admitted.readClipboard).toBeTypeOf('function');
  expect(admitted.writeClipboard).toBeTypeOf('function');
  expect(admitted.setSetting).toBeTypeOf('function');
  expect(admitted.readSetting).toBeTypeOf('function');
  expect(admitted.readAlert).toBeTypeOf('function');
  expect(admitted.acceptAlert).toBeTypeOf('function');

  const refused = createAppleSystemOperations({
    host,
    device: appleDevice('ios', 'device'),
    signal,
  });
  expect(refused.readClipboard).toBeUndefined();
  expect(refused.writeClipboard).toBeTypeOf('function');
  expect(refused.setSetting).toBeTypeOf('function');
  expect(refused.readSetting).toBeUndefined();
  expect(refused.readAlert).toBeTypeOf('function');
  expect(resolve).not.toHaveBeenCalled();
});

test('binds the settings write leg without the read leg on an unverified simulator family', async () => {
  // An Apple TV simulator keeps every settings mutation the retired admission gave it and gains no
  // read: binding follows the two cells independently, which is what the read leg exists for.
  const resolve = vi.fn(async () => ({}) as unknown as Interactor);
  const host = { localInteractors: { resolve } };
  const bound = createAppleSystemOperations({
    host,
    device: appleDevice('tvos', 'simulator'),
    signal: new AbortController().signal,
  });
  expect(bound.setSetting).toBeTypeOf('function');
  expect(bound.readSetting).toBeUndefined();
});

test('the system runtime binds every catalog operation its facts admit', () => {
  // The runtime names the families it binds, so an admitted operation outside them would go unbound.
  const host = { localInteractors: { resolve: vi.fn(async () => ({}) as unknown as Interactor) } };
  const signal = new AbortController().signal;
  const devices = [
    appleDevice('ios', 'simulator'),
    appleDevice('ios', 'device'),
    appleDevice('tvos', 'simulator'),
    appleDevice('macos', 'device'),
  ];
  for (const device of devices) {
    const facts: Readonly<Record<string, { available: boolean }>> = appleSystemFacts(device);
    const bound: Readonly<Record<string, unknown>> = createAppleSystemOperations({
      host,
      device,
      signal,
    });
    for (const { operation } of INTERACTOR_OPERATIONS) {
      const fact = facts[operation];
      if (fact === undefined) continue;
      expect(typeof bound[operation], `${device.id} ${operation}`).toBe(
        fact.available ? 'function' : 'undefined',
      );
    }
  }
});
