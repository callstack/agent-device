import type { WebPlatformSelection } from '@agent-device/contracts/platform-plugin';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { OwnedProcessRecordWriter } from '@agent-device/contracts/platform-runtime-host';
import type { ScreenRecordingRuntimeHost } from '@agent-device/contracts/screen-recording-runtime-host';

/** Lazy host-only composition; platform semantics stay package-owned. */
export function createScreenRecordingRuntimeHost(options: {
  ownedProcesses?: OwnedProcessRecordWriter;
  host: HostEnvironment;
  web?: WebPlatformSelection;
}): ScreenRecordingRuntimeHost {
  const host = options.host;
  const android: ScreenRecordingRuntimeHost['android'] = Object.freeze({
    resolve: async (device) => {
      const { createAndroidScreenRecordingTransport } =
        await import('./platform-runtime-screen-recording-android-host.ts');
      return await createAndroidScreenRecordingTransport(device, host);
    },
  });
  const web: ScreenRecordingRuntimeHost['web'] = Object.freeze({
    resolve: async (device) => {
      const { resolveWebScreenRecordingTransport } =
        await import('./platform-runtime-screen-recording-web-host.ts');
      return await resolveWebScreenRecordingTransport(device, options.web);
    },
  });
  const outputs: ScreenRecordingRuntimeHost['outputs'] = Object.freeze({
    prepare: async (outputPath) => {
      if (!outputPath.toLowerCase().endsWith('.webm')) {
        const { prepareVideoValidator } = await import('@agent-device/capture-kit/recording-video');
        void prepareVideoValidator(host).catch(() => {});
      }
      const { createScreenRecordingOutputHost } =
        await import('./platform-runtime-screen-recording-output-host.ts');
      await createScreenRecordingOutputHost().prepare(outputPath);
    },
    copy: async (input) => {
      const { createScreenRecordingOutputHost } =
        await import('./platform-runtime-screen-recording-output-host.ts');
      await createScreenRecordingOutputHost().copy(input);
    },
    remove: async (filePath) => {
      const { createScreenRecordingOutputHost } =
        await import('./platform-runtime-screen-recording-output-host.ts');
      return await createScreenRecordingOutputHost().remove(filePath);
    },
  });
  const finalize: ScreenRecordingRuntimeHost['finalize'] = Object.freeze({
    sniff: async (input) => {
      const { createScreenRecordingFinalizer } =
        await import('./platform-runtime-screen-recording-finalizer-host.ts');
      await createScreenRecordingFinalizer(host).sniff(input);
    },
    complete: async (input, signal) => {
      const { createScreenRecordingFinalizer } =
        await import('./platform-runtime-screen-recording-finalizer-host.ts');
      return await createScreenRecordingFinalizer(host).complete(input, signal);
    },
  });
  const ownedProcesses: OwnedProcessRecordWriter =
    options.ownedProcesses ??
    Object.freeze({
      replace: () => {},
      clear: () => {},
    });
  return Object.freeze({
    apple: createLazyAppleHost(host),
    android,
    harmony: createLazyHarmonyHost(),
    web,
    outputs,
    finalize,
    ownedProcesses,
  });
}

function createLazyAppleHost(host: HostEnvironment): ScreenRecordingRuntimeHost['apple'] {
  const load = async () => {
    const { createAppleScreenRecordingHost } =
      await import('./platform-runtime-screen-recording-apple-host.ts');
    return createAppleScreenRecordingHost(host);
  };
  return Object.freeze({
    availability: async (device) => (await load()).availability(device),
    runRunner: async (device, request, signal) =>
      await (await load()).runRunner(device, request, signal),
    startSimulator: async (device, outputPath, signal) =>
      await (await load()).startSimulator(device, outputPath, signal),
    physicalDeviceRecorder: async (device) => await (await load()).physicalDeviceRecorder(device),
    startUsbCapture: async (device, outputPath, signal) =>
      await (await load()).startUsbCapture(device, outputPath, signal),
    inspectProcess: async (marker) => await (await load()).inspectProcess(marker),
    terminateProcess: async (marker) => await (await load()).terminateProcess(marker),
    inspectRunner: async (device, sessionId, authority) =>
      await (await load()).inspectRunner(device, sessionId, authority),
    retrieveRunnerRecording: async (device, remotePath, outputPath, signal) =>
      await (await load()).retrieveRunnerRecording(device, remotePath, outputPath, signal),
    captureClockAnchor: async (device, appBundleId, signal, requestId) =>
      await (await load()).captureClockAnchor(device, appBundleId, signal, requestId),
    isRunnerBundleId: async (bundleId) => await (await load()).isRunnerBundleId(bundleId),
  });
}

function createLazyHarmonyHost(): ScreenRecordingRuntimeHost['harmony'] {
  const load = async () => {
    const { createHarmonyScreenRecordingHost } =
      await import('./platform-runtime-screen-recording-harmony-host.ts');
    return createHarmonyScreenRecordingHost();
  };
  return Object.freeze({
    start: async (device, fileName) => await (await load()).start(device, fileName),
    stop: async (device, signal) => await (await load()).stop(device, signal),
    findMedia: async (device, fileName, signal) =>
      await (await load()).findMedia(device, fileName, signal),
    stageMedia: async (device, input, signal) =>
      await (await load()).stageMedia(device, input, signal),
    stagedFileSize: async (device, remotePath, signal) =>
      await (await load()).stagedFileSize(device, remotePath, signal),
    pull: async (device, input, signal) => await (await load()).pull(device, input, signal),
    exportSha256: async (outputPath) => await (await load()).exportSha256(outputPath),
    remove: async (device, remotePath, signal) =>
      await (await load()).remove(device, remotePath, signal),
    removeMedia: async (device, mediaUri, signal) =>
      await (await load()).removeMedia(device, mediaUri, signal),
  });
}
