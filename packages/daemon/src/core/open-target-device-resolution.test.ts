import { expect, test } from 'vitest';
import { withTestDeviceInventory } from '@agent-device/device-selection/inventory-gateways-fixtures';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DaemonRequest } from './daemon-request.ts';
import { resolveOpenTargetDeviceOptions } from './open-target-device-resolution.ts';
import { resolveRequestTargetDeviceSelection } from './request-device-resolution.ts';

const simulator = (
  name: string,
  appleOs: DeviceInfo['appleOs'],
  osVersion: string,
  booted = false,
): DeviceInfo => ({
  platform: 'apple',
  appleOs,
  target: appleOs === 'tvos' ? 'tv' : 'mobile',
  kind: 'simulator',
  id: `${name}@${osVersion}`,
  name,
  osVersion,
  booted,
});

// A fresh CI host: three iOS runtimes with five iPhones each, and nothing booted.
const FIFTEEN_IPHONES = ['26.2', '26.4', '26.5'].flatMap((osVersion) =>
  ['iPhone Air', 'iPhone 17 Pro Max', 'iPhone 17 Pro', 'iPhone 17e', 'iPhone 17'].map((name) =>
    simulator(name, 'ios', osVersion),
  ),
);
const TVS = [simulator('Apple TV', 'tvos', '26.5'), simulator('Apple TV 4K', 'tvos', '26.5')];
const IPADS = [simulator('iPad Air', 'ipados', '26.5'), simulator('iPad Pro', 'ipados', '26.5')];
const PHONES = ['a', 'b'].map((name): DeviceInfo => ({
  ...simulator(name, 'ios', '26.5'),
  kind: 'device',
}));
const booted = (device: DeviceInfo): DeviceInfo => ({ ...device, booted: true });
const IOS = { platform: 'ios' } as const;

async function openSelection(devices: DeviceInfo[], flags: DaemonRequest['flags']) {
  const req: DaemonRequest = {
    token: 't',
    session: 'default',
    command: 'open',
    positionals: ['com.apple.Preferences'],
    flags,
  };
  return await withTestDeviceInventory({ local: async () => devices }, () =>
    resolveRequestTargetDeviceSelection(req, resolveOpenTargetDeviceOptions(req, {})),
  );
}

test.each<[string, DeviceInfo[], DaemonRequest['flags'], string]>([
  [
    'the newest of 15 stopped iPhones',
    [...TVS, ...IPADS, ...FIFTEEN_IPHONES],
    IOS,
    'iPhone 17@26.5',
  ],
  [
    'the one booted simulator',
    [...FIFTEEN_IPHONES, booted(simulator('Mine', 'ios', '26.2'))],
    IOS,
    'Mine@26.2',
  ],
  ['the --udid', FIFTEEN_IPHONES, { ...IOS, udid: 'iPhone Air@26.2' }, 'iPhone Air@26.2'],
  ['the --device', FIFTEEN_IPHONES, { ...IOS, device: 'iPhone 17e' }, 'iPhone 17e@26.2'],
])('an open takes %s', async (_label, devices, flags, id) => {
  const selection = await openSelection(devices, flags);
  expect(selection.device.id).toBe(id);
  expect(selection.reason === 'newest-bootable-local').toBe(id === 'iPhone 17@26.5');
});

test.each<[string, DeviceInfo[], DaemonRequest['flags']]>([
  ['two booted iPads beside stopped iPhones', [...FIFTEEN_IPHONES, ...IPADS.map(booted)], IOS],
  ['stopped TVs asked for by target', [...TVS, ...FIFTEEN_IPHONES], { ...IOS, target: 'tv' }],
  ['stopped iPads only', IPADS, IOS],
  ['unreachable physical iPhones', PHONES, IOS],
  ['stopped iPhones without a platform', FIFTEEN_IPHONES, {}],
])('an open still refuses %s', async (_label, devices, flags) => {
  await expect(openSelection(devices, flags)).rejects.toMatchObject({ code: 'AMBIGUOUS_MATCH' });
});
