import assert from 'node:assert/strict';
import { sendToDaemon } from '@agent-device/daemon-client';
import { inspectDeviceClaims } from '@agent-device/daemon-contracts/device-claims';
import { mkdtempForTest } from '@agent-device/test-kit';
import { test } from 'vitest';
import { respondToAndroidSettingsAdbCommand } from './android-world.ts';
import { assertRpcOk } from './assertions.ts';
import { PROVIDER_SCENARIO_ANDROID } from './fixtures.ts';
import { createProviderScenarioHarness, withProviderScenarioResource } from './harness.ts';

const device = PROVIDER_SCENARIO_ANDROID;
const flags = { platform: 'android', serial: device.id, testIme: false } as const;

test.each([
  { path: 'waits for the holder', waitMs: 2_000, disconnect: "device 'emulator-5554' not found" },
  { path: 'queues behind shutdown', waitMs: undefined, disconnect: 'device offline' },
])('Android open refuses a vanished transport when it $path', async ({ waitMs, disconnect }) => {
  const inventoryRead = Promise.withResolvers<void>();
  const shutdownStarted = Promise.withResolvers<void>();
  const finishShutdown = Promise.withResolvers<void>();
  const progress = Promise.withResolvers<void>();
  const env = { AGENT_DEVICE_CLAIMS_DIR: await mkdtempForTest('android-open-contention-') };
  let observeInventory = false;
  let online = true;

  await withProviderScenarioResource(
    () =>
      createProviderScenarioHarness({
        env,
        deviceInventoryProvider: async () => {
          if (observeInventory) inventoryRead.resolve();
          return online ? [device] : [];
        },
        androidAdbProvider: () => ({
          exec: async (args) => {
            const command = args.join(' ');
            if (command === 'emu kill') {
              shutdownStarted.resolve();
              await finishShutdown.promise;
              online = false;
            }
            if (!online && command === 'shell getprop sys.boot_completed') {
              return { stdout: '', stderr: `adb: ${disconnect}`, exitCode: 1 };
            }
            return respondToAndroidSettingsAdbCommand([...args], '', '', {});
          },
        }),
      }),
    async (daemon) => {
      assertRpcOk(await daemon.callCommand('open', [], flags, { session: 'holder' }));
      const shutdown = () =>
        daemon.callCommand('close', [], { ...flags, shutdown: true }, { session: 'holder' });
      const open = () =>
        sendToDaemon(
          {
            command: 'open',
            session: 'contender',
            positionals: [],
            flags: { ...flags, stateDir: daemon.stateDir, daemonTransport: 'http', waitMs },
            meta: waitMs === undefined ? undefined : { requestProgress: 'command' },
          },
          {
            authToken: daemon.token,
            daemonLifecycle: 'attach',
            onProgress: (event) => {
              if (event.type === 'command' && event.message.startsWith('Waiting for ')) {
                progress.resolve();
              }
            },
          },
        );

      let close: ReturnType<typeof shutdown>;
      let contender: ReturnType<typeof open>;
      try {
        if (waitMs === undefined) {
          close = shutdown();
          await Promise.race([shutdownStarted.promise, close]);
          observeInventory = true;
          contender = open();
          await Promise.race([inventoryRead.promise, contender]);
        } else {
          contender = open();
          await Promise.race([progress.promise, contender]);
          close = shutdown();
          await Promise.race([shutdownStarted.promise, close]);
        }
      } finally {
        finishShutdown.resolve();
      }

      const [closedResponse] = await Promise.all([
        close,
        assert.rejects(contender, { code: 'DEVICE_NOT_FOUND' }),
      ]);
      const closed = assertRpcOk(closedResponse);
      assert.deepEqual(closed.shutdown, { success: true, exitCode: 0, stdout: '', stderr: '' });
      assert.deepEqual(await daemon.client().sessions.list(), []);
      assert.deepEqual(inspectDeviceClaims({ serial: device.id }, env), []);
    },
  );
});
