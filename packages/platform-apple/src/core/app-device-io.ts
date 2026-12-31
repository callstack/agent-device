import { isMacOs, isTvOsDevice, type DeviceInfo } from '@agent-device/kernel/device';
import {
  asAppError,
  createRequestCanceledError,
  discloseUnclassifiedDispatch,
} from '@agent-device/kernel/errors';
import { requireExecSuccess } from '@agent-device/host-kit/command';
import { ensureBootedSimulator, requireSimulatorDevice } from './simulator.ts';
import { macOsDesktop } from './macos-desktop.ts';
import { runSimctlForDevice } from './simctl-execution.ts';
import { runAppleRunnerCommand } from './runner-client.ts';
import type { AppleRunnerCommandOptions } from '@agent-device/apple-runner';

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
 * Writes the device's pasteboard: the macOS host's directly, and a simulator's from the runner's
 * own process or the native-only input helper. `simctl pbcopy` hands the simulator only a promise of the data, owned by the `simctl`
 * process that exits before anything on the device reads it, so the pasteboard ends up empty. tvOS
 * has no `UIPasteboard` for its runner to write, so a tvOS simulator keeps `simctl pbcopy`.
 */
export async function writeIosClipboardText(
  device: DeviceInfo,
  text: string,
  runnerOptions?: AppleRunnerCommandOptions,
): Promise<void> {
  if (isMacOs(device)) {
    await macOsDesktop().writeClipboardText(text);
    return;
  }
  requireSimulatorDevice(device, 'clipboard');
  if (isTvOsDevice(device)) {
    const signal = runnerOptions?.signal;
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
  const { isNativeOnlyIosSimulator } = await import('../simulator-native-only.ts');
  if (isNativeOnlyIosSimulator(device)) {
    let attempted = false;
    try {
      const { resolveSimulatorInput } = await import('../simulator-input/contact.ts');
      const signal = runnerOptions?.signal;
      await ensureBootedSimulator(device, { signal });
      const { binary, toolchain } = await resolveSimulatorInput(signal);
      if (signal?.aborted) throw createRequestCanceledError({ dispatched: 'no' }, signal.reason);
      attempted = true;
      requireExecSuccess(
        await runSimctlForDevice(
          device,
          ['spawn', device.id, binary, 'pasteboard', String(Buffer.byteLength(text))],
          {
            stdin: text,
            envOverrides: { DEVELOPER_DIR: toolchain.developerDir },
            timeoutMs: 5000,
            allowFailure: true,
            signal,
          },
        ),
        'Failed to write the iOS simulator clipboard',
      );
    } catch (error) {
      const failure = asAppError(error);
      throw discloseUnclassifiedDispatch(
        failure,
        attempted && failure.code !== 'TOOL_MISSING' ? 'unknown' : 'no',
      );
    }
    return;
  }
  await runAppleRunnerCommand(device, { command: 'pasteboardWrite', text }, runnerOptions);
}
