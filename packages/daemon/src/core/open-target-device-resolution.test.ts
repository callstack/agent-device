import { expect, test } from 'vitest';
import { withTestDeviceInventory } from '@agent-device/device-selection/inventory-gateways-fixtures';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DaemonRequest } from './daemon-request.ts';
import { resolveOpenTargetDeviceOptions } from './open-target-device-resolution.ts';
import { resolveRequestTargetDeviceSelection } from './request-device-resolution.ts';

const simulator = (
  id: string,
  appleOs: DeviceInfo['appleOs'],
  osVersion: string,
  booted = false,
): DeviceInfo => ({
  platform: 'apple',
  appleOs,
  target: appleOs === 'tvos' ? 'tv' : 'mobile',
  kind: 'simulator',
  id,
  name: id,
  osVersion,
  booted,
});

const STOPPED_IPHONES = [
  simulator('iPhone 16', 'ios', '26.2'),
  simulator('iPhone 17 Pro', 'ios', '26.5'),
  simulator('iPhone 17', 'ios', '26.5'),
];
const STOPPED_TVS = [simulator('TV', 'tvos', '26.5'), simulator('TV 4K', 'tvos', '26.5')];
const IPADS = [simulator('iPad Air', 'ipados', '26.5'), simulator('iPad Pro', 'ipados', '26.5')];
const PHYSICAL = ['a', 'b'].map((id) => ({ ...simulator(id, 'ios', '26.5'), kind: 'device' }));

test.each<[string, DeviceInfo[], DaemonRequest['flags'], string | undefined]>([
  [
    'nothing booted',
    [...STOPPED_TVS, ...IPADS, ...STOPPED_IPHONES],
    { platform: 'ios' },
    'iPhone 17',
  ],
  [
    'one booted iPhone',
    [...STOPPED_IPHONES, simulator('mine', 'ios', '26.2', true)],
    { platform: 'ios' },
    'mine',
  ],
  [
    'two booted iPads and stopped iPhones',
    [...STOPPED_IPHONES, ...IPADS.map((ipad) => ({ ...ipad, booted: true }))],
    { platform: 'ios' },
    undefined,
  ],
  ['stopped TVs only', STOPPED_TVS, { platform: 'ios' }, undefined],
  [
    'stopped TVs by target',
    [...STOPPED_TVS, ...STOPPED_IPHONES],
    { platform: 'ios', target: 'tv' },
    undefined,
  ],
  ['stopped iPads only', IPADS, { platform: 'ios' }, undefined],
  ['unreachable physical iPhones', PHYSICAL as DeviceInfo[], { platform: 'ios' }, undefined],
  ['no platform', STOPPED_IPHONES, {}, undefined],
])('open with %s', async (_label, devices, flags, picked) => {
  const req: DaemonRequest = {
    token: 't',
    session: 'default',
    command: 'open',
    positionals: ['com.apple.Preferences'],
    flags,
  };
  const selection = withTestDeviceInventory({ local: async () => devices }, () =>
    resolveRequestTargetDeviceSelection(req, resolveOpenTargetDeviceOptions(req, {})),
  );
  if (picked) expect((await selection).device.id).toBe(picked);
  else await expect(selection).rejects.toMatchObject({ code: 'AMBIGUOUS_MATCH' });
});
