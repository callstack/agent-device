import { withTestDeviceInventory } from '@agent-device/device-selection/inventory-gateways-fixtures';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { expect, test } from 'vitest';
import { buildReplayTestShardTargetResolver } from '../session-test-shard-devices.ts';

const ANDROID_ONE: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel 8',
  kind: 'emulator',
  booted: true,
};
const ANDROID_TWO: DeviceInfo = { ...ANDROID_ONE, id: 'emulator-5556', name: 'Pixel 8 Pro' };

test('shards do not count an app simulator as a device', async () => {
  const simulator: DeviceInfo = { ...ANDROID_ONE, id: 'apksim:demo', kind: 'simulator' };
  const targets = await withTestDeviceInventory(
    {
      local: async (request) => [
        ...(request.includeAppSimulators ? [simulator] : []),
        ANDROID_ONE,
        ANDROID_TWO,
      ],
    },
    async () =>
      await buildReplayTestShardTargetResolver({ platform: 'android', shardAll: 2 }, {})(2),
  );
  expect(targets.map(({ id }) => id)).toEqual([ANDROID_ONE.id, ANDROID_TWO.id]);
});
