import { expect, test } from 'vitest';
import { createAppleScreenRecordingHost } from './platform-runtime-screen-recording-apple-host.ts';
import { withAppleRunnerScreenRecordingTransport } from './platform-runtime-screen-recording-apple-runner-transport.ts';
import { withAppleSimulatorScreenRecordingTransport } from './platform-runtime-screen-recording-apple-transport.ts';
import { createLiveTestHostEnvironment, createTestHostEnvironment } from '@agent-device/test-kit';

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

function recorderHost(recorder: string | undefined) {
  return createAppleScreenRecordingHost(
    createTestHostEnvironment({
      env: recorder === undefined ? {} : { AGENT_DEVICE_IOS_DEVICE_RECORDER: recorder },
    }),
  );
}

test('a physical iPhone keeps the runner recorder unless the operator selects USB capture', async () => {
  await expect(recorderHost(undefined).physicalDeviceRecorder(device)).resolves.toBe('runner');
  await expect(recorderHost('runner').physicalDeviceRecorder(device)).resolves.toBe('runner');
  await expect(recorderHost('usb-capture').physicalDeviceRecorder(device)).resolves.toBe(
    'usb-capture',
  );
});

test('USB capture applies only to a local physical iPhone or iPad', async () => {
  const host = recorderHost('usb-capture');
  await expect(host.physicalDeviceRecorder(simulator)).resolves.toBe('runner');
  await expect(host.physicalDeviceRecorder({ ...device, appleOs: 'tvos' })).resolves.toBe('runner');
  await expect(host.physicalDeviceRecorder({ ...device, appleOs: 'ipados' })).resolves.toBe(
    'usb-capture',
  );
  await withAppleSimulatorScreenRecordingTransport(undefined, async () => {
    await expect(host.physicalDeviceRecorder(device)).resolves.toBe('runner');
  });
});

test('an unknown recorder selection is refused as invalid arguments', async () => {
  await expect(recorderHost('quicktime').physicalDeviceRecorder(device)).rejects.toMatchObject({
    code: 'INVALID_ARGS',
  });
});

test('a provider that scopes only the runner recorder keeps its iPhone on the runner', async () => {
  await withAppleRunnerScreenRecordingTransport(undefined, async () => {
    await expect(recorderHost('usb-capture').physicalDeviceRecorder(device)).resolves.toBe(
      'runner',
    );
  });
});

test('an unknown recorder selection leaves devices that are not iPhones or iPads recording', async () => {
  const host = recorderHost('quicktime');
  await expect(host.physicalDeviceRecorder(simulator)).resolves.toBe('runner');
  await expect(host.physicalDeviceRecorder({ ...device, appleOs: 'macos' })).resolves.toBe(
    'runner',
  );
  await expect(host.physicalDeviceRecorder({ ...device, appleOs: 'tvos' })).resolves.toBe('runner');
});
