import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import type { DoctorCheck } from '@agent-device/contracts/observability';
import type { HostDiagnosticsContext } from '@agent-device/contracts/host-diagnostics';
import { commandFirstLine } from '@agent-device/provision-kit/toolchain-probe';
import { hostPlatform } from '@agent-device/host-kit/process';
import {
  probeIosCopyTransport,
  readIosDeviceDetails,
  readIosDeviceLockState,
  type IosCopyTransportProbeResult,
  type IosDeviceDetails,
  type IosDeviceLockState,
} from './core/physical-device-coredevice.ts';
import { hasCachedAppleRunnerArtifact, prewarmAppleRunnerCache } from './core/runner-client.ts';

type AppleToolchainProbe = {
  selectedPath: string | undefined;
  versionLine: string | undefined;
};

export async function appleToolchainCheck(signal?: AbortSignal): Promise<DoctorCheck> {
  const versionLine = await commandFirstLine('xcodebuild', ['-version'], signal);
  if (!versionLine) return missingAppleToolchainCheck();

  return appleProbeCheck({
    selectedPath: await commandFirstLine('xcode-select', ['-p'], signal),
    versionLine,
  });
}

/**
 * Doctor doubles as the fresh-machine warmup: when an iOS simulator is in scope and the runner
 * artifact is not built yet, kick the build in the background so the first `open` skips the
 * ~10s xcodebuild build. The check line makes the warmup visible either way. The warmup drives
 * local xcodebuild: skip on non-macOS hosts and for provider-backed devices, whose runner lives
 * with the remote daemon.
 */
export async function appleRunnerWarmupCheck(
  device: DeviceInfo,
  context: HostDiagnosticsContext,
): Promise<DoctorCheck | undefined> {
  if (!isIosFamily(device) || device.kind !== 'simulator') return undefined;
  if (hostPlatform() !== 'darwin' || context.isProviderDevice(device)) return undefined;
  context.signal?.throwIfAborted();
  context.emitProgress(`Checking iOS runner build cache (${device.name})...`);
  if (await hasCachedAppleRunnerArtifact(device)) {
    return {
      id: 'ios-runner-cache',
      status: 'pass',
      summary: 'iOS runner artifact cached; first open skips the runner build',
    };
  }
  context.signal?.throwIfAborted();
  const buildTimeoutMs = context.remainingMs?.();
  if (buildTimeoutMs === 0) return undefined;
  void prewarmAppleRunnerCache(device, { signal: context.signal, buildTimeoutMs });
  context.emitProgress(`Warming iOS runner build cache in the background (${device.name})...`);
  return {
    id: 'ios-runner-cache',
    status: 'pass',
    summary:
      'iOS runner build started in the background; the first open gets faster once it completes',
    hint: 'Run `agent-device prepare ios-runner` to wait for a fully warmed runner instead.',
  };
}

function isPhysicalCoreDeviceTarget(device: DeviceInfo, context: HostDiagnosticsContext): boolean {
  if (!isIosFamily(device) || device.kind !== 'device') return false;
  if (device.iosPhysicalDeviceBackend === 'xctest') return false;
  return hostPlatform() === 'darwin' && !context.isProviderDevice(device);
}

function formatPhysicalDeviceLockLabel(lockState: IosDeviceLockState | null): string {
  if (lockState?.passcodeRequired === true) {
    return lockState.unlockedSinceBoot === false ? 'locked (not unlocked since boot)' : 'locked';
  }
  return lockState?.passcodeRequired === false ? 'unlocked' : 'unreadable';
}

function resolvePhysicalDeviceStatus(
  details: IosDeviceDetails | null,
  lockState: IosDeviceLockState | null,
  copyTransport: IosCopyTransportProbeResult | undefined,
): DoctorCheck['status'] {
  if (lockState?.passcodeRequired === true) return 'warn';
  if (copyTransport && copyTransport.status !== 'pass') return 'warn';
  if (!details || lockState?.passcodeRequired === undefined) return 'info';
  return 'pass';
}

function formatPhysicalDeviceSummary(
  device: DeviceInfo,
  details: IosDeviceDetails | null,
  lockState: IosDeviceLockState | null,
  copyTransport: IosCopyTransportProbeResult | undefined,
): string {
  const parts = [
    `transport=${details?.transportType ?? 'unknown'}`,
    `tunnel=${details?.tunnelState ?? 'unknown'}`,
    `lock=${formatPhysicalDeviceLockLabel(lockState)}`,
    ...(copyTransport
      ? [`copyTransport=${copyTransport.status} (${copyTransport.durationMs}ms)`]
      : []),
  ];
  return `Physical iOS device ${device.name}: ${parts.join(', ')}`;
}

/**
 * Reports physical iOS device CoreDevice transport, tunnel, and lock state.
 * When `context.probeCopy` is enabled, runs a bounded read-only file-listing probe to surface
 * CoreDevice copy-transport stalls and distinguish locked-device stalls from service hangs.
 */
export async function applePhysicalDeviceReadinessCheck(
  device: DeviceInfo,
  context: HostDiagnosticsContext,
): Promise<DoctorCheck | undefined> {
  if (!isPhysicalCoreDeviceTarget(device, context)) return undefined;
  context.signal?.throwIfAborted();
  const budgetMs = context.remainingMs?.();
  if (budgetMs === 0) return undefined;
  context.emitProgress(`Checking physical iOS device state (${device.name})...`);
  const [details, lockState] = await Promise.all([
    readIosDeviceDetails(device, budgetMs, context.signal),
    readIosDeviceLockState(device, budgetMs, context.signal),
  ]);
  context.signal?.throwIfAborted();
  const probeBudgetMs = context.probeCopy ? context.remainingMs?.() : 0;
  const copyTransport =
    context.probeCopy && probeBudgetMs !== 0
      ? await probeIosCopyTransport(device, {
          timeoutBudgetMs: probeBudgetMs,
          lockState,
          signal: context.signal,
        })
      : undefined;
  context.signal?.throwIfAborted();
  const hint = resolvePhysicalDeviceReadinessHint(device, details, lockState, copyTransport);
  return {
    id: 'ios-physical-device',
    status: resolvePhysicalDeviceStatus(details, lockState, copyTransport),
    summary: formatPhysicalDeviceSummary(device, details, lockState, copyTransport),
    ...(hint ? { hint } : {}),
    evidence: {
      transportType: details?.transportType ?? null,
      tunnelState: details?.tunnelState ?? null,
      passcodeRequired: lockState?.passcodeRequired ?? null,
      unlockedSinceBoot: lockState?.unlockedSinceBoot ?? null,
      ...(copyTransport ? { copyTransport } : {}),
    },
  };
}

function resolvePhysicalDeviceReadinessHint(
  device: DeviceInfo,
  details: IosDeviceDetails | null,
  lockState: IosDeviceLockState | null,
  copyTransport: IosCopyTransportProbeResult | undefined,
): string | undefined {
  if (lockState?.passcodeRequired === true) {
    const bootNote =
      lockState.unlockedSinceBoot === false ? ' and enter the passcode once after boot' : '';
    const copyNote =
      copyTransport && copyTransport.status !== 'pass'
        ? ' The copy-transport probe stalled/failed while locked.'
        : ' File-copy operations (`devicectl device copy from`) can hang or time out while locked.';
    return `Unlock ${device.name}${bootNote}, then retry.${copyNote}`;
  }
  if (copyTransport?.status === 'timeout') {
    const lockContext = lockState?.passcodeRequired === false ? ' while unlocked' : '';
    return `CoreDevice files-domain readiness probe timed out${lockContext}. Reconnect the cable or restart Xcode and CoreDeviceService, then retry.`;
  }
  if (copyTransport?.status === 'failed') {
    return `CoreDevice files-domain readiness probe failed. Verify trust and connection with \`xcrun devicectl device info files --device ${device.id} --domain-type systemCrashLogs\`.`;
  }
  const lockKnown = lockState?.passcodeRequired !== undefined;
  if (!details && !lockKnown) {
    return `CoreDevice did not report details or lock state. Run \`xcrun devicectl device info details --device ${device.id} --json-output -\` and \`xcrun devicectl device info lockState --device ${device.id} --json-output -\` while unlocked and connected by cable.`;
  }
  if (!lockKnown) {
    return `CoreDevice did not report lock state. Run \`xcrun devicectl device info lockState --device ${device.id} --json-output -\` while unlocked and connected by cable.`;
  }
  if (!details) {
    return `CoreDevice did not report device details. Run \`xcrun devicectl device info details --device ${device.id} --json-output -\` while unlocked and connected by cable.`;
  }
  return undefined;
}

function appleProbeCheck(probe: AppleToolchainProbe): DoctorCheck {
  return {
    id: 'toolchain',
    status: appleToolchainStatus(probe),
    summary: appleToolchainSummary(probe),
    evidence: {
      selectedPath: probe.selectedPath ?? null,
      xcodeVersion: probe.versionLine ?? null,
    },
  };
}

function appleToolchainStatus(probe: AppleToolchainProbe): DoctorCheck['status'] {
  return probe.versionLine ? 'pass' : 'info';
}

function appleToolchainSummary(probe: AppleToolchainProbe): string {
  if (!probe.versionLine) return 'Apple toolchain: xcodebuild version check failed.';
  if (!probe.selectedPath) {
    return `Apple toolchain: ${probe.versionLine}; xcode-select path unavailable.`;
  }
  return `Apple toolchain: ${probe.versionLine}; xcode-select ${probe.selectedPath}.`;
}

function missingAppleToolchainCheck(): DoctorCheck {
  return {
    id: 'toolchain',
    status: 'info',
    summary: 'Apple toolchain: xcodebuild version check failed.',
    hint: 'Install/select Xcode and complete first launch/license setup if xcodebuild reports it.',
    command: 'xcodebuild -version',
  };
}
