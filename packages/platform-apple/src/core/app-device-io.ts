import {
  isHandheldAppleDevice,
  isMacOs,
  isTvOsDevice,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import { requireExecSuccess } from '@agent-device/host-kit/command';
import { ensureBootedSimulator, requireSimulatorDevice } from './simulator.ts';
import { macOsDesktop } from './macos-desktop.ts';
import { runSimctlForDevice } from './simctl-execution.ts';
import { runAppleRunnerCommand } from './runner-client.ts';
import {
  resolveRunnerContainerBundleIds,
  type AppleRunnerCommandOptions,
} from '@agent-device/apple-runner';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { AppError } from '@agent-device/kernel/errors';
import { retryWithPolicy } from '@agent-device/host-kit/retry';
import { launchCoreDeviceApp } from './physical-device-coredevice.ts';

type ClipboardWriteOptions = Readonly<{
  env: Readonly<EnvMap>;
  /** The session app, which a physical-device write returns to. */
  appBundleId?: string;
  runnerOptions?: AppleRunnerCommandOptions;
}>;

export async function readIosClipboardText(device: DeviceInfo): Promise<string> {
  if (isMacOs(device)) {
    return await macOsDesktop().readClipboardText();
  }
  requireSimulatorDevice(device, 'clipboard');
  await ensureBootedSimulator(device);
  const result = requireExecSuccess(
    await runSimctlForDevice(device, ['pbpaste', device.id], { allowFailure: true }),
    'Failed to read iOS simulator clipboard',
  );
  return result.stdout.replaceAll('\r\n', '\n').replace(/\n$/, '');
}

/**
 * Writes the device's pasteboard: the macOS host's directly, and a simulator's or a physical
 * iPhone's or iPad's from the runner's own process. `simctl pbcopy` hands the simulator only a
 * promise of the data, owned by the `simctl` process that exits before anything on the device reads
 * it, so the pasteboard ends up empty. tvOS has no `UIPasteboard` for its runner to write, so a tvOS
 * simulator keeps `simctl pbcopy`.
 */
export async function writeIosClipboardText(
  device: DeviceInfo,
  text: string,
  options: ClipboardWriteOptions,
): Promise<void> {
  if (isMacOs(device)) {
    await macOsDesktop().writeClipboardText(text);
    return;
  }
  if (device.kind === 'device' && isHandheldAppleDevice(device)) {
    await writePhysicalDeviceClipboardText(device, text, options);
    return;
  }
  requireSimulatorDevice(device, 'clipboard');
  if (isTvOsDevice(device)) {
    const signal = options.runnerOptions?.signal;
    await ensureBootedSimulator(device, { signal });
    requireExecSuccess(
      await runSimctlForDevice(device, ['pbcopy', device.id], {
        allowFailure: true,
        stdin: text,
        signal,
      }),
      'Failed to write tvOS simulator clipboard',
    );
    return;
  }
  await runAppleRunnerCommand(device, { command: 'pasteboardWrite', text }, options.runnerOptions);
}

/**
 * A physical device refuses its pasteboard to a background process, which the runner is while an app
 * is in front. So a refused write brings the runner to the front, writes again, and returns to the
 * session app. The refused first write also proves the runner is running: launching a stopped runner
 * by bundle id would start it without its test session. The runner cannot bring itself forward,
 * because XCTest waits for the activated app to idle, and that app is the runner.
 */
async function writePhysicalDeviceClipboardText(
  device: DeviceInfo,
  text: string,
  { env, appBundleId, runnerOptions }: ClipboardWriteOptions,
): Promise<void> {
  const write = () =>
    runAppleRunnerCommand(device, { command: 'pasteboardWrite', text }, runnerOptions);
  try {
    await write();
    return;
  } catch (error) {
    if (!isPasteboardWriteRefused(error) || device.iosPhysicalDeviceBackend === 'xctest') {
      throw error;
    }
  }
  const [runnerBundleId] = resolveRunnerContainerBundleIds(env);
  const returnToApp = async () => {
    if (appBundleId) await launchCoreDeviceApp(device, appBundleId);
  };
  await launchCoreDeviceApp(device, runnerBundleId!);
  try {
    // `devicectl` can answer before iOS has made the runner active.
    await retryWithPolicy(
      write,
      {
        maxAttempts: 5,
        baseDelayMs: 200,
        maxDelayMs: 1_000,
        jitter: 0,
        shouldRetry: isPasteboardWriteRefused,
      },
      { signal: runnerOptions?.signal },
    );
  } catch (error) {
    await returnToApp().catch(() => {
      if (error instanceof AppError) {
        error.details = {
          ...error.details,
          foregroundWarning: 'Could not bring the session app back to the foreground.',
        };
      }
    });
    throw error;
  }
  await returnToApp();
}

function isPasteboardWriteRefused(error: unknown): boolean {
  return (
    error instanceof AppError && error.details?.['runnerErrorCode'] === 'PASTEBOARD_WRITE_REFUSED'
  );
}
