import { expect, test } from 'vitest';
import { createAppleScreenRecordingHost } from './platform-runtime-screen-recording-apple-host.ts';
import { withAppleRunnerScreenRecordingTransport } from './platform-runtime-screen-recording-apple-runner-transport.ts';
import { withAppleSimulatorScreenRecordingTransport } from './platform-runtime-screen-recording-apple-transport.ts';
import { createLiveTestHostEnvironment, createTestHostEnvironment } from '@agent-device/test-kit';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { withCommandExecutorOverride } from '@agent-device/host-kit/command';

const simulator = {
  platform: 'apple' as const,
  appleOs: 'ios' as const,
  id: 'sim',
  name: 'Simulator',
  kind: 'simulator' as const,
  target: 'mobile' as const,
  booted: true,
};
const device = { ...simulator, id: 'device', kind: 'device' as const };

test('reports unavailable facts for generic scoped Apple providers', async () => {
  const host = createAppleScreenRecordingHost(createLiveTestHostEnvironment());
  await withAppleRunnerScreenRecordingTransport(undefined, async () => {
    await expect(host.availability(device)).resolves.toMatchObject({ available: false });
  });
  await withAppleSimulatorScreenRecordingTransport(undefined, async () => {
    await expect(host.availability(simulator)).resolves.toMatchObject({ available: false });
  });
});

test('reports a focused simulator transport as available', async () => {
  const host = createAppleScreenRecordingHost(createLiveTestHostEnvironment());
  await withAppleSimulatorScreenRecordingTransport(
    {
      available: true,
      mode: 'transport-composed',
      start: async () => {
        throw new Error('unused');
      },
    },
    async () => {
      await expect(host.availability(simulator)).resolves.toEqual({ available: true });
    },
  );
});

const cabledIphone = { ...device, id: '00008130-001824261190001C' };

async function selected(target: DeviceInfo) {
  const host = createAppleScreenRecordingHost(createTestHostEnvironment());
  return await withCommandExecutorOverride(
    async () => ({
      stdout: '"USB Serial Number" = "00008130001824261190001C"',
      stderr: '',
      exitCode: 0,
    }),
    async () => await host.physicalDeviceRecorder(target),
  );
}

test('a cabled physical iPhone or iPad records through USB capture with no setting', async () => {
  await expect(selected(cabledIphone)).resolves.toBe('usb-capture');
  const ipad = { ...cabledIphone, appleOs: 'ipados' as const };
  await expect(selected(ipad)).resolves.toBe('usb-capture');
});

test('devices that are not physical iPhones or iPads keep their recorder', async () => {
  await expect(selected({ ...cabledIphone, kind: 'simulator' })).resolves.toBe('runner');
  await expect(selected({ ...cabledIphone, appleOs: 'tvos' })).resolves.toBe('runner');
  await expect(selected({ ...cabledIphone, appleOs: 'macos' })).resolves.toBe('runner');
});

test('a provider that scopes either recording transport keeps its iPhone on the runner', async () => {
  await withAppleSimulatorScreenRecordingTransport(undefined, async () => {
    await expect(selected(cabledIphone)).resolves.toBe('runner');
  });
  await withAppleRunnerScreenRecordingTransport(undefined, async () => {
    await expect(selected(cabledIphone)).resolves.toBe('runner');
  });
});
