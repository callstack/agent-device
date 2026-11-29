import type {
  ApplePhysicalDeviceRecorder,
  ScreenRecordingRuntimeHost,
} from '@agent-device/contracts/screen-recording-runtime-host';
import { AppError } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { HostEnvironment } from '@agent-device/kernel/source-value';

export function createAppleScreenRecordingHost(
  host: HostEnvironment,
): ScreenRecordingRuntimeHost['apple'] {
  return Object.freeze({
    availability: appleScreenRecordingAvailability,
    runRunner: async (device, request, signal) => {
      const { runAppleRecordingRunner } =
        await import('./platform-runtime-screen-recording-apple-runner-host.ts');
      return await runAppleRecordingRunner(device, request, signal);
    },
    startSimulator: async (device, outputPath, signal) => {
      const { startAppleSimulatorRecording } =
        await import('./platform-runtime-screen-recording-apple-simulator-host.ts');
      return await startAppleSimulatorRecording(device, outputPath, signal);
    },
    physicalDeviceRecorder: async (device) => await applePhysicalDeviceRecorder(host, device),
    startUsbCapture: async (device, outputPath, signal) => {
      const { startAppleUsbCaptureRecording } =
        await import('./platform-runtime-screen-recording-apple-usb-capture-host.ts');
      return await startAppleUsbCaptureRecording(host, device, outputPath, signal);
    },
    inspectProcess: async (marker) => {
      const { inspectAppleHostRecorderProcess } =
        await import('./platform-runtime-screen-recording-apple-host-recorder.ts');
      return inspectAppleHostRecorderProcess(marker);
    },
    terminateProcess: async (marker) => {
      const { terminateAppleHostRecorderProcess } =
        await import('./platform-runtime-screen-recording-apple-host-recorder.ts');
      return await terminateAppleHostRecorderProcess(marker);
    },
    inspectRunner: async (device, runnerSessionId, runnerAuthority) => {
      const { inspectAppleRunnerOwnership } =
        await import('./platform-runtime-screen-recording-apple-runner-host.ts');
      return await inspectAppleRunnerOwnership(device, runnerSessionId, runnerAuthority);
    },
    retrieveRunnerRecording: async (device, remotePath, outputPath, signal) => {
      const { retrieveAppleRunnerRecording } =
        await import('./platform-runtime-screen-recording-apple-runner-host.ts');
      await retrieveAppleRunnerRecording(device, remotePath, outputPath, host.env, signal);
    },
    captureClockAnchor: async (device, appBundleId, signal, requestId) => {
      const { captureAppleClockAnchor } =
        await import('./platform-runtime-screen-recording-apple-runner-host.ts');
      return await captureAppleClockAnchor(device, appBundleId, signal, requestId);
    },
    isRunnerBundleId: async (bundleId) => {
      const { isAppleRunnerBundleId } =
        await import('./platform-runtime-screen-recording-apple-runner-host.ts');
      return await isAppleRunnerBundleId(bundleId, host.env);
    },
  });
}

async function appleScreenRecordingAvailability(device: DeviceInfo) {
  if (device.kind === 'simulator') {
    const { resolveAppleSimulatorScreenRecordingTransport } =
      await import('./platform-runtime-screen-recording-apple-transport.ts');
    return resolveAppleSimulatorScreenRecordingTransport().available
      ? ({ available: true } as const)
      : ({
          available: false,
          hint: 'Configure a focused Apple simulator recording transport for this provider.',
        } as const);
  }
  const { resolveAppleRunnerScreenRecordingTransport } =
    await import('./platform-runtime-screen-recording-apple-runner-transport.ts');
  return resolveAppleRunnerScreenRecordingTransport().available
    ? ({ available: true } as const)
    : ({
        available: false,
        hint: 'This scoped Apple runner provider does not expose durable recording authority.',
      } as const);
}

const PHYSICAL_DEVICE_RECORDER_ENV = 'AGENT_DEVICE_IOS_DEVICE_RECORDER';

/**
 * The operator chooses USB screen capture per daemon. It records only through this host's own USB
 * ports, so a scoped provider's device keeps its runner recorder.
 */
async function applePhysicalDeviceRecorder(
  host: HostEnvironment,
  device: DeviceInfo,
): Promise<ApplePhysicalDeviceRecorder> {
  if (device.kind !== 'device') return 'runner';
  if (device.appleOs !== 'ios' && device.appleOs !== 'ipados') return 'runner';
  const configured = host.env[PHYSICAL_DEVICE_RECORDER_ENV]?.trim() || 'runner';
  if (configured !== 'runner' && configured !== 'usb-capture') {
    throw new AppError(
      'INVALID_ARGS',
      `${PHYSICAL_DEVICE_RECORDER_ENV} must be runner or usb-capture, not ${configured}`,
      {
        hint: `Restart the daemon with ${PHYSICAL_DEVICE_RECORDER_ENV} unset, runner, or usb-capture.`,
      },
    );
  }
  if (configured === 'runner') return 'runner';
  const [
    { resolveAppleSimulatorScreenRecordingTransport },
    { resolveAppleRunnerScreenRecordingTransport },
  ] = await Promise.all([
    import('./platform-runtime-screen-recording-apple-transport.ts'),
    import('./platform-runtime-screen-recording-apple-runner-transport.ts'),
  ]);
  // USB capture replaces the runner recorder, so both recording transports must be this host's own.
  return resolveAppleSimulatorScreenRecordingTransport().mode === 'local' &&
    resolveAppleRunnerScreenRecordingTransport().authority === 'local-lease'
    ? 'usb-capture'
    : 'runner';
}
