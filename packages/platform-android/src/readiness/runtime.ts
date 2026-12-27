import {
  BOOT_TIMEOUT_REASON,
  type EnsureReadyInput,
} from '@agent-device/contracts/device-readiness-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { HostCommandResult } from '@agent-device/contracts/platform-runtime-host';

/** Readiness reads exactly these host ports; the lifecycle binding composes the same subset. */
export type AndroidReadinessHost = Pick<
  PlatformRuntimeHost,
  'clock' | 'commands' | 'deviceReadiness' | 'toolchains'
>;
import type { DeviceInfo } from '@agent-device/kernel/device';
import { deviceShellArgv } from '@agent-device/kernel/device-shell';
import {
  AppError,
  asAppError,
  discloseDispatch,
  REQUEST_CANCELED_REASONS,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { bootFailureHint } from '@agent-device/provision-kit/boot-diagnostics';
import {
  type AndroidAdbExecutor,
  androidAdbResultError,
  attachAdbFailureHint,
  resolveAndroidAdbExecutor,
  runAdbShell,
} from '../adb-executor.ts';
import { withFailureReason } from '../adb-failure.ts';
import {
  androidBootFailureReason,
  buildAndroidBootError,
  isTransientAndroidBootFailure,
} from '../emulator-lifecycle.ts';

const BOOT_TIMEOUT_MS = 120_000;
const POLL_MS = 1_000;
const ANDROID_READINESS_REASONS = {
  // The boot state of the selected Android device could not be read, so the open did not start.
  probeFailed: { reason: 'android-readiness-probe-failed' },
} as const satisfies ReasonTable<'open'>;

export async function confirmAndroidDeviceOnline(
  host: AndroidReadinessHost,
  device: DeviceInfo,
  deadlineAtMs: number | undefined,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const serial = device.id;
  const observation = await observeBootProbe(
    host,
    serial,
    bootDeadlineAtMs(host, { deadlineAtMs }),
    signal,
    resolveAndroidAdbExecutor(device),
  );
  signal.throwIfAborted();
  const failure = observation.failure;
  if (!failure || failure.details?.bootObservation === 'not_ready') return;
  switch (failure.details?.adbFailure) {
    case 'device_not_found':
    case 'device_offline':
    case 'no_devices':
    case 'device_unauthorized':
      throw new AppError(
        'DEVICE_NOT_FOUND',
        `No online Android device with serial ${serial}`,
        { ...failure.details, serial, dispatched: 'no' },
        failure,
      );
    default:
      throw discloseDispatch(
        withFailureReason(failure, ANDROID_READINESS_REASONS.probeFailed.reason, 'readiness-probe'),
        'no',
      );
  }
}

export async function ensureAndroidReady(
  host: AndroidReadinessHost,
  device: DeviceInfo,
  input: EnsureReadyInput & Readonly<{ headless: boolean }>,
  signal: AbortSignal,
): Promise<DeviceInfo> {
  signal.throwIfAborted();
  // A device addressed by its emulator serial is running: readiness waits for that serial to boot
  // and never discovers or launches around it, so a device that leaves inventory between reads is
  // answered by its own wait — a boot timeout or a failed probe — and never by a cold launch of a
  // replacement for the same AVD (#5745). Only a device addressed by AVD name, which inventory
  // cannot see running, takes the bring-up path.
  if (device.kind === 'emulator' && !isRunningEmulator(device)) {
    return await ensureEmulatorReady(host, device, input, signal);
  }
  if (device.booted !== true) {
    // A device already running at its own address: this request launched nothing, so the boot wait
    // reports its spent budget to no one.
    await waitForBoot(host, device.id, bootDeadlineAtMs(host, input), signal, {
      budgetSpentWithBootRunning: false,
    });
  }
  return { ...device, booted: true };
}

async function ensureEmulatorReady(
  host: AndroidReadinessHost,
  device: DeviceInfo,
  input: EnsureReadyInput & Readonly<{ headless: boolean }>,
  signal: AbortSignal,
): Promise<DeviceInfo> {
  await prepareAndroidEmulatorToolchain(host);
  const request = inventoryRequest(input);
  const deadlineAtMs = bootDeadlineAtMs(host, input);
  const available = await host.deviceReadiness.androidEmulator.discover(request, signal);
  const selected = requireAvailableAvd(available, device.name, input.serial);

  const existing = isRunningEmulator(selected) ? selected : undefined;
  const launchedPid = existing
    ? undefined
    : await host.deviceReadiness.androidEmulator.launch(
        selected.name,
        input.headless,
        deadlineAtMs - host.clock.now(),
      );
  // Where the boot wait got to. Only a boot wait that ran out the startup budget leaves the emulator
  // coming up; a step that failed on its own does not, even past the deadline.
  const bootWait: BootWaitProgress = { budgetSpentWithBootRunning: false };
  // The device this boot last named: the AVD until the launched emulator answers, then its serial.
  // Only a boot that got a serial can ask who owns the launch; the earlier window keeps its launch.
  let bootDevice: DeviceInfo = selected;
  try {
    const discovered =
      existing ??
      (await waitForDiscovery(
        host,
        selected.name,
        request,
        input.serial,
        deadlineAtMs,
        signal,
        bootWait,
      ));
    bootDevice = discovered;
    await waitForBoot(host, discovered.id, deadlineAtMs, signal, bootWait);
    const refreshed = (await host.deviceReadiness.androidEmulator.discover(request, signal)).find(
      (candidate) => candidate.id === discovered.id,
    );
    const ready = { ...(refreshed ?? discovered), name: selected.name, booted: true };
    if (launchedPid !== undefined && input.onAndroidEmulatorLaunch) {
      const identity = await host.deviceReadiness.androidEmulator.bindLaunchedEmulator?.(
        launchedPid,
        ready,
      );
      signal.throwIfAborted();
      input.onAndroidEmulatorLaunch(identity);
    }
    return ready;
  } catch (error) {
    // An aborted request is the abort owner's decision, never the boot wait's spent budget.
    const keepsBootRunning = !signal.aborted && bootWait.budgetSpentWithBootRunning;
    if (launchedPid !== undefined && !keepsBootRunning) {
      await stopFailedLaunch(host, input, launchedPid, bootDevice, signal, error);
    }
    signal.throwIfAborted();
    throw error;
  }
}

/**
 * Settles this request's launch after its boot failed. A signal happens only under the composed
 * stop's claim-lock proof that no other session or claim owns the device (#4993); a boot with no
 * composed stop, and a boot that failed before discovery named a serial (#5759), keep their
 * launches. The device the stop settles is the one discovery matched by normalized AVD name —
 * distinct AVDs can share a normalized display name, and a model-fallback name can coincidentally
 * match an AVD — a limit of the address readiness resolves.
 */
async function stopFailedLaunch(
  host: AndroidReadinessHost,
  input: EnsureReadyInput,
  launchedPid: number,
  bootDevice: DeviceInfo,
  signal: AbortSignal,
  bootFailure: unknown,
): Promise<void> {
  if (!isRunningEmulator(bootDevice)) {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_emulator_launch_stop_deferred',
      data: {
        pid: launchedPid,
        device: bootDevice.id,
        reason: 'serial-unnamed',
        // A deferred event can only arise before discovery named a serial, so the noncancelled
        // failure here is always the discovery read itself: a specific stable cause. An aborted
        // request keeps the typed cancellation reason. A deferred record never carries the
        // failure's raw text, which can embed adb output and paths.
        bootFailureReason: signal.aborted
          ? REQUEST_CANCELED_REASONS.canceled.reason
          : 'discovery-failed',
      },
    });
    return;
  }
  const stopUnownedLaunch = input.stopUnownedAndroidEmulatorLaunch;
  if (!stopUnownedLaunch) {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_emulator_launch_stop_uncomposed',
      data: { pid: launchedPid, device: bootDevice.id },
    });
    return;
  }
  try {
    await stopUnownedLaunch({
      pid: launchedPid,
      device: bootDevice,
      // The stop is the host's own terminate: it signals only while the recorded start time and
      // the launched AVD still name the process this boot started, never one that answered the
      // serial later.
      stop: async () => await host.deviceReadiness.androidEmulator.terminate(launchedPid),
    });
  } catch (error) {
    // The composed stop answers its own uncertainty; a stop that throws instead keeps the launch
    // and must not replace the boot failure the caller is owed.
    emitDiagnostic({
      level: 'warn',
      phase: 'android_emulator_launch_stop_failed',
      data: {
        pid: launchedPid,
        device: bootDevice.id,
        error: error instanceof Error ? error.message : String(error),
        bootFailure: bootFailure instanceof Error ? bootFailure.message : String(bootFailure),
      },
    });
  }
}

async function prepareAndroidEmulatorToolchain(host: AndroidReadinessHost): Promise<void> {
  await host.toolchains.prepare('android');
  if (!(await host.commands.which('adb'))) {
    throw new AppError('TOOL_MISSING', 'adb not found in PATH');
  }
  if (!(await host.commands.which('emulator'))) {
    throw new AppError('TOOL_MISSING', 'emulator not found in PATH');
  }
}

function requireAvailableAvd(
  available: readonly DeviceInfo[],
  avdName: string,
  serial?: string,
): DeviceInfo {
  const selected = findByAvdName(available, avdName, serial);
  if (selected) return selected;
  throw new AppError('DEVICE_NOT_FOUND', `No Android emulator AVD named ${avdName}`, {
    requestedAvdName: avdName,
    availableAvds: available.map((candidate) => candidate.name),
    hint: 'Run `emulator -list-avds` and pass an existing AVD name to --device.',
  });
}

async function waitForDiscovery(
  host: AndroidReadinessHost,
  avdName: string,
  request: ReturnType<typeof inventoryRequest>,
  serial: string | undefined,
  deadline: number,
  signal: AbortSignal,
  bootWait: BootWaitProgress,
): Promise<DeviceInfo> {
  while (host.clock.now() < deadline) {
    const devices = await host.deviceReadiness.androidEmulator.discover(request, signal);
    const device = findByAvdName(devices, avdName, serial);
    if (device && isRunningEmulator(device)) return device;
    await host.clock.sleep(POLL_MS, signal);
  }
  // The launched emulator may still be coming up: the budget ran out before it answered.
  bootWait.budgetSpentWithBootRunning = true;
  throw bootTimeoutError('Android emulator did not appear in time', { avdName, serial });
}

async function waitForBoot(
  host: AndroidReadinessHost,
  serial: string,
  deadline: number,
  signal: AbortSignal,
  bootWait: BootWaitProgress,
): Promise<void> {
  const startedAtMs = host.clock.now();
  while (host.clock.now() < deadline) {
    signal.throwIfAborted();
    const observation = await observeBootProbe(host, serial, deadline, signal);
    if (observation.booted) return;
    // Retry/stop decisions consume the typed probe evidence, never message or stdout wording.
    if (observation.failure && !isTransientAndroidBootFailure(observation.failure)) {
      // This probe's own failure ended a boot whose budget ran out: the emulator is still coming up.
      if (host.clock.now() >= deadline) bootWait.budgetSpentWithBootRunning = true;
      throwBootProbeFailure(
        host,
        observation.failure,
        serial,
        startedAtMs,
        host.clock.now() >= deadline,
      );
    }
    await host.clock.sleep(POLL_MS, signal);
  }
  bootWait.budgetSpentWithBootRunning = true;
  throw bootTimeoutError('Android device failed to finish booting', { serial });
}

/**
 * Whether the boot wait itself ran out its startup budget with the emulator still coming up, which
 * is the one answer that leaves it booting after a failure. The wait owns this: only it can tell its
 * own spent budget apart from a later step that failed once the clock happened to be past the
 * deadline.
 */
type BootWaitProgress = { budgetSpentWithBootRunning: boolean };

type BootProbeObservation = Readonly<{ booted: boolean; failure?: AppError }>;

async function observeBootProbe(
  host: AndroidReadinessHost,
  serial: string,
  deadline: number,
  signal: AbortSignal,
  adb?: AndroidAdbExecutor,
): Promise<BootProbeObservation> {
  let result: HostCommandResult;
  try {
    const timeoutMs = Math.min(10_000, Math.max(1, deadline - host.clock.now()));
    const words = ['getprop', 'sys.boot_completed'];
    result = adb
      ? await runAdbShell(adb, words, { allowFailure: true, timeoutMs, signal })
      : await host.commands.run(
          {
            executable: 'adb',
            args: deviceShellArgv('adb', 'shell', words, ['-s', serial]),
            allowFailure: true,
            timeoutMs,
          },
          signal,
        );
  } catch (error) {
    // Cancellation stays immediate and keeps the abort owner's typed reason.
    signal.throwIfAborted();
    // A non-AppError (a spawn failure, say) is a failed boot command, as it was before the typed
    // evidence: it never reaches the caller as UNKNOWN.
    return { booted: false, failure: attachAdbFailureHint(asAppError(error, 'COMMAND_FAILED')) };
  }
  if (result.stdout.trim() === '1' && (!adb || result.exitCode === 0)) return { booted: true };
  if (result.exitCode === 0) {
    return {
      booted: false,
      // exec-guard-allow: getprop exits 0 while the device is still booting;
      // the trio is diagnostic context for the poll miss, not an exec-exit wrap.
      failure: new AppError('COMMAND_FAILED', 'Android device is still booting', {
        serial,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        bootObservation: 'not_ready',
      }),
    };
  }
  // The shared adb construction point stamps the typed failure evidence on the failed result.
  // A signal kill reports a null exit code; the adb result shape wants a concrete failure code.
  return {
    booted: false,
    failure: androidAdbResultError(
      'Android boot probe failed',
      { ...result, exitCode: result.exitCode ?? 1 },
      { serial },
    ),
  };
}

function throwBootProbeFailure(
  host: AndroidReadinessHost,
  failure: AppError,
  serial: string,
  startedAtMs: number,
  budgetSpent: boolean,
): never {
  const reason = androidBootFailureReason(failure);
  const details = {
    serial,
    elapsedMs: host.clock.now() - startedAtMs,
    hint: bootFailureHint(reason),
    ...(failure.details ?? {}),
    reason,
  };
  throw buildAndroidBootError(failure, reason, budgetSpent, details);
}

function bootTimeoutError(message: string, details: Record<string, unknown>): AppError {
  return new AppError('COMMAND_FAILED', message, {
    ...details,
    reason: BOOT_TIMEOUT_REASON,
    hint: 'The emulator keeps booting in the background. Retry once it is up, or pass a larger --timeout.',
  });
}

/** The caller's `--timeout` deadline when stated, else the default boot wait from now. */
function bootDeadlineAtMs(host: AndroidReadinessHost, input: EnsureReadyInput): number {
  return input.deadlineAtMs ?? host.clock.now() + BOOT_TIMEOUT_MS;
}

function inventoryRequest(input: EnsureReadyInput) {
  return {
    platform: 'android' as const,
    kind: 'emulator' as const,
    ...(input.serial ? { serial: input.serial } : {}),
    ...(input.androidSerialAllowlist
      ? { androidSerialAllowlist: [...input.androidSerialAllowlist] }
      : {}),
  };
}

function findByAvdName(
  devices: readonly DeviceInfo[],
  avdName: string,
  serial?: string,
): DeviceInfo | undefined {
  const expected = normalizeName(avdName);
  return devices.find(
    (candidate) =>
      candidate.platform === 'android' &&
      candidate.kind === 'emulator' &&
      normalizeName(candidate.name) === expected &&
      (!serial || !isRunningEmulator(candidate) || candidate.id === serial),
  );
}

function isRunningEmulator(device: DeviceInfo): boolean {
  return device.id.startsWith('emulator-');
}

function normalizeName(value: string): string {
  return value.toLowerCase().replaceAll('_', ' ').replaceAll(/\s+/g, ' ').trim();
}
