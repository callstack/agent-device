import { expect, test } from 'vitest';
import { withTestDeviceInventory } from '@agent-device/device-selection/inventory-gateways-fixtures';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DaemonRequest } from './daemon-request.ts';
import { resolveOpenTargetDeviceOptions } from './open-target-device-resolution.ts';
import { resolveRequestTargetDeviceSelection } from './request-device-resolution.ts';

const simulator = (id: string, name: string, osVersion: string, booted = false): DeviceInfo => ({
  platform: 'apple',
  appleOs: 'ios',
  target: 'mobile',
  kind: 'simulator',
  id,
  name,
  osVersion,
  booted,
});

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

const SHUT_DOWN = [
  simulator('old', 'iPhone 16', '26.2'),
  simulator('pro', 'iPhone 17 Pro', '26.5'),
  simulator('plain', 'iPhone 17', '26.5'),
];

test('an iOS open that names no device picks the newest shut-down simulator', async () => {
  const selection = await openSelection(SHUT_DOWN, { platform: 'ios' });
  expect(selection.device.id).toBe('plain');
  expect(selection.reason).toBe('newest-bootable-local');
});

test('an iOS open uses the one booted simulator and refuses a booted tie', async () => {
  const booted = simulator('booted', 'iPhone 16', '26.2', true);
  const single = await openSelection([...SHUT_DOWN, booted], { platform: 'ios' });
  expect(single.device.id).toBe('booted');
  await expect(
    openSelection([booted, { ...booted, id: 'booted-2' }], { platform: 'ios' }),
  ).rejects.toMatchObject({ code: 'AMBIGUOUS_MATCH' });
});

test('an Android open still refuses a tie', async () => {
  const emulator = (id: string): DeviceInfo => ({
    platform: 'android',
    kind: 'emulator',
    target: 'mobile',
    id,
    name: id,
    booted: false,
  });
  await expect(
    openSelection([emulator('a'), emulator('b')], { platform: 'android' }),
  ).rejects.toMatchObject({ code: 'AMBIGUOUS_MATCH' });
});
