import type { IosDeviceReadiness } from '@agent-device/apple-runner';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import type { DoctorCheck } from '@agent-device/contracts/observability';
import type { HostDiagnosticsContext } from '@agent-device/contracts/host-diagnostics';
import { commandFirstLine } from '@agent-device/provision-kit/toolchain-probe';
import { hostPlatform } from '@agent-device/host-kit/process';
import { IOS_DEVICE_UNREACHABLE_HINT } from './core/devicectl.ts';
import { isCoreDeviceReachable } from './core/devicectl-device.ts';
import { readIosDeviceReadiness } from './core/physical-device-coredevice.ts';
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
  const { isNativeOnlyIosSimulator } = await import('./simulator-native-only.ts');
  if (isNativeOnlyIosSimulator(device)) {
    return {
      id: 'ios-runner-cache',
      status: 'info',
      summary: 'iOS simulators run without the XCTest runner in this daemon; nothing was built',
    };
  }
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

function isReadinessDegraded(readiness: IosDeviceReadiness): boolean {
  return (
    readiness.available &&
    (readiness.developerMode === 'disabled' || readiness.developerDiskImage === 'unavailable')
  );
}

function formatPhysicalDeviceLockLabel(readiness: IosDeviceReadiness): string {
  if (readiness.passcodeRequired === true) {
    return readiness.unlockedSinceBoot === false ? 'locked (not unlocked since boot)' : 'locked';
  }
  return readiness.passcodeRequired === false ? 'unlocked' : 'unreadable';
}

function resolvePhysicalDeviceStatus(readiness: IosDeviceReadiness): DoctorCheck['status'] {
  if (readiness.passcodeRequired === true || isReadinessDegraded(readiness)) return 'warn';
  if (!readiness.available || readiness.passcodeRequired === undefined) return 'info';
  return 'pass';
}

function formatPhysicalDeviceFacts(readiness: IosDeviceReadiness): string {
  return [
    `transport=${readiness.transportType ?? 'unknown'}`,
    `tunnel=${readiness.tunnelState ?? 'unknown'}`,
    `lock=${formatPhysicalDeviceLockLabel(readiness)}`,
    ...(readiness.available && readiness.developerMode === 'disabled'
      ? ['developerMode=disabled']
      : []),
    ...(readiness.available && readiness.developerDiskImage === 'unavailable'
      ? ['ddi=unavailable']
      : []),
  ].join(', ');
}

function physicalDeviceVerdict(
  device: DeviceInfo,
  readiness: IosDeviceReadiness,
): Pick<DoctorCheck, 'status' | 'summary' | 'hint'> {
  const facts = formatPhysicalDeviceFacts(readiness);
  // Every other fact is stale while the device is unreachable, so only the step that reaches it helps.
  if (!isCoreDeviceReachable(readiness.tunnelState)) {
    return {
      status: 'warn',
      summary: `Physical iOS device ${device.name} is unreachable: ${facts}`,
      hint: IOS_DEVICE_UNREACHABLE_HINT,
    };
  }
  const hint = resolvePhysicalDeviceHint(device, readiness);
  return {
    status: resolvePhysicalDeviceStatus(readiness),
    summary: `Physical iOS device ${device.name}: ${facts}`,
    ...(hint ? { hint } : {}),
  };
}

function resolvePhysicalDeviceHint(
  device: DeviceInfo,
  readiness: IosDeviceReadiness,
): string | undefined {
  const hints: string[] = [];
  if (readiness.passcodeRequired === true) {
    const bootNote =
      readiness.unlockedSinceBoot === false ? ' and enter the passcode once after boot' : '';
    hints.push(`Unlock ${device.name}${bootNote}, then retry.`);
  }
  if (readiness.available && readiness.developerMode === 'disabled') {
    hints.push(readiness.remedies.developerModeOff);
  } else if (readiness.available && readiness.developerDiskImage === 'unavailable') {
    hints.push(readiness.remedies.developerDiskImageUnavailable);
  }
  if (hints.length > 0) return hints.join(' ');
  if (!readiness.available) return readiness.hint;
  if (readiness.passcodeRequired === undefined) {
    return `CoreDevice did not report lock state. Run \`xcrun devicectl device info lockState --device ${device.id} --json-output -\` while unlocked and connected by cable.`;
  }
  return undefined;
}

/** Reports physical iOS device CoreDevice transport, tunnel, lock, and developer readiness state. */
export async function applePhysicalDeviceReadinessCheck(
  device: DeviceInfo,
  context: HostDiagnosticsContext,
): Promise<DoctorCheck | undefined> {
  if (!isPhysicalCoreDeviceTarget(device, context)) return undefined;
  context.signal?.throwIfAborted();
  const budgetMs = context.remainingMs?.();
  if (budgetMs === 0) return undefined;
  context.emitProgress(`Checking physical iOS device state (${device.name})...`);
  const readiness = await readIosDeviceReadiness(device, budgetMs, context.signal);
  context.signal?.throwIfAborted();
  return {
    id: 'ios-physical-device',
    ...physicalDeviceVerdict(device, readiness),
    evidence: {
      transportType: readiness.transportType ?? null,
      tunnelState: readiness.tunnelState ?? null,
      passcodeRequired: readiness.passcodeRequired ?? null,
      unlockedSinceBoot: readiness.unlockedSinceBoot ?? null,
      developerMode: readiness.available ? readiness.developerMode : null,
      developerDiskImage: readiness.available ? readiness.developerDiskImage : null,
    },
  };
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
