import { promises as fs } from 'node:fs';

import assert from 'node:assert/strict';
import { test } from 'vitest';

import { createRequestCanceledError, isRequestCanceledError } from '@agent-device/kernel/errors';
import { listIosApps } from '../app-resolution.ts';
import { listCoreDeviceApps } from '../physical-device-apps.ts';
import { resolveIosPhysicalDeviceControl } from '../physical-device-control.ts';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../tool-provider.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';

const IOS_DEVICE: DeviceInfo = {
  platform: 'apple',
  id: 'physical-device-1',
  name: 'iPhone',
  kind: 'device',
  booted: true,
};

const APPS_PAYLOAD = {
  result: {
    apps: [
      { bundleIdentifier: 'com.apple.Maps', name: 'Maps', url: 'file:///Maps.app/' },
      { bundleIdentifier: 'com.example.demo', name: 'Demo', url: 'file:///Demo.app/' },
    ],
  },
};

type ControlBoundaryCall = {
  args: string[];
  signal?: AbortSignal;
};

/**
 * A controlled command boundary at the provider's devicectl launch: every launch is recorded
 * with the options it carried, and `onLaunch` runs while the command is in flight.
 */
async function withRecordingDevicectlBoundary(
  onLaunch: (call: ControlBoundaryCall) => Promise<void> | void,
  run: (calls: ControlBoundaryCall[]) => Promise<void>,
): Promise<void> {
  const calls: ControlBoundaryCall[] = [];
  const provider = createLocalAppleToolProvider({
    devicectl: {
      run: async (args, options) => {
        const call: ControlBoundaryCall = { args: [...args], signal: options?.signal };
        calls.push(call);
        await onLaunch(call);
        await writeJsonOutput(args, APPS_PAYLOAD);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  });
  await withAppleToolProvider(provider, async () => await run(calls));
}

async function writeJsonOutput(args: string[], payload: unknown): Promise<void> {
  const outputPath = args[args.indexOf('--json-output') + 1];
  assert.ok(outputPath, 'devicectl launch must carry --json-output');
  await fs.writeFile(outputPath, JSON.stringify(payload), 'utf8');
}

test('listIosApps answers a normal physical listing without a signal', async () => {
  await withRecordingDevicectlBoundary(
    async () => {},
    async (calls) => {
      const apps = await listIosApps(IOS_DEVICE, 'all');
      assert.deepEqual(
        apps.map((app) => app.bundleId),
        ['com.apple.Maps', 'com.example.demo'],
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.signal, undefined);
      assert.deepEqual(calls[0]?.args.slice(0, 4), ['device', 'info', 'apps', '--device']);
    },
  );
});

test('listIosApps refuses an already-aborted signal before launching devicectl', async () => {
  const controller = new AbortController();
  controller.abort();

  await withRecordingDevicectlBoundary(
    async () => {
      assert.fail('an already-aborted signal must not launch devicectl');
    },
    async (calls) => {
      await assert.rejects(
        () => listIosApps(IOS_DEVICE, 'all', { signal: controller.signal }),
        (error: unknown) => isRequestCanceledError(error),
      );
      assert.equal(calls.length, 0);
    },
  );
});

test('listIosApps cancels an in-flight physical listing with the caller signal', async () => {
  const controller = new AbortController();
  const inFlight = Promise.withResolvers<void>();

  await withRecordingDevicectlBoundary(
    async (call) => {
      // The signal must reach the devicectl launch: that is where the host exec
      // registers its abort handler and kills the in-flight child.
      assert.equal(call.signal, controller.signal, 'the caller signal reaches the launch');
      inFlight.resolve();
      // Stand in for the host exec: it ends an in-flight child on abort and
      // answers with its own typed cancellation error.
      await new Promise((_resolve, reject) => {
        const onAbort = () => reject(createRequestCanceledError({ deviceId: IOS_DEVICE.id }));
        if (call.signal?.aborted) onAbort();
        else call.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    async (calls) => {
      const listing = listIosApps(IOS_DEVICE, 'all', { signal: controller.signal });
      await inFlight.promise;
      controller.abort();

      await assert.rejects(() => listing, (error: unknown) => isRequestCanceledError(error));
      assert.equal(calls.length, 1);
    },
  );
});

test('the CoreDevice control route carries the caller signal into the devicectl launch', async () => {
  const controller = new AbortController();

  await withRecordingDevicectlBoundary(
    async (call) => {
      assert.equal(call.signal, controller.signal);
    },
    async (calls) => {
      const apps = await resolveIosPhysicalDeviceControl(IOS_DEVICE).listApps(IOS_DEVICE, 'all', {
        signal: controller.signal,
      });
      assert.equal(apps.length, 2);
      assert.equal(calls.length, 1);
    },
  );
});

test('listCoreDeviceApps refuses an already-aborted signal without launching', async () => {
  const controller = new AbortController();
  controller.abort();

  await withRecordingDevicectlBoundary(
    async () => {
      assert.fail('an already-aborted signal must not launch devicectl');
    },
    async (calls) => {
      await assert.rejects(
        () => listCoreDeviceApps(IOS_DEVICE, 'all', { signal: controller.signal }),
        (error: unknown) => isRequestCanceledError(error),
      );
      assert.equal(calls.length, 0);
    },
  );
});
