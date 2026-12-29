import path from 'node:path';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import { resolveIosSimulatorDeviceSetPath } from '@agent-device/kernel/device-isolation';
import { normalizeError } from '@agent-device/kernel/errors';
import type {
  AppleToolHost,
  ScopedSimctlArgs,
  ScopedSimctlCommand,
} from '@agent-device/contracts/platform-runtime-host';

declare const simulatorAddress: unique symbol;
/**
 * A simulator udid with the resolved set that holds it (undefined for the default set); minted only
 * from a DeviceInfo. Two devices name the same simulator only when both fields match.
 */
export type SimulatorAddress = Readonly<{ udid: string; simulatorSetPath: string | undefined }> & {
  readonly [simulatorAddress]: true;
};

export function simulatorAddressFor(device: DeviceInfo): SimulatorAddress {
  const simulatorSetPath =
    isIosFamily(device) && device.kind === 'simulator'
      ? resolveIosSimulatorDeviceSetPath(device.simulatorSetPath)
      : undefined;
  return Object.freeze({ udid: device.id, simulatorSetPath }) as SimulatorAddress;
}

function scopeSimctlArgs(
  simulatorSetPath: string | undefined,
  args: readonly string[],
): ScopedSimctlArgs {
  const resolvedSetPath = resolveIosSimulatorDeviceSetPath(simulatorSetPath);
  const scoped = resolvedSetPath ? ['--set', resolvedSetPath, ...args] : [...args];
  return Object.freeze(scoped) as ScopedSimctlArgs;
}

/** `simctl help`: probes that simctl runs at all, so it names no set. */
export function simctlAvailabilityProbeArgs(): ScopedSimctlArgs {
  return scopeSimctlArgs(undefined, ['help']);
}

/**
 * `simctl list -j` over one simulator set; `undefined` lists the default set. The unfiltered
 * listing carries devices together with the device types and runtimes that describe them.
 */
export function simctlListInventoryArgs(simulatorSetPath: string | undefined): ScopedSimctlArgs {
  return scopeSimctlArgs(simulatorSetPath, ['list', '-j']);
}

/** Arguments that follow the `simctl` tool name, scoped to the simulator set holding the device. */
export function scopeSimctlArgsForDevice(
  device: DeviceInfo,
  args: readonly string[],
): ScopedSimctlArgs {
  return scopeSimctlArgs(simulatorAddressFor(device).simulatorSetPath, args);
}

/**
 * Whether a `simctl boot` was refused because the Simulator was already up. CoreSimulator answers
 * this with text and a non-zero exit rather than a distinguishable code, so this is the one read of
 * it in the package: a boot refused this way was NOT performed by the call that asked for it. The
 * wording is CoreSimulator's own — `Unable to boot device in current state: Booted`.
 */
export function simctlBootRefusedAlreadyBooted(output: string): boolean {
  const lowered = output.toLowerCase();
  return lowered.includes('already booted') || lowered.includes('current state: booted');
}

export function buildSimctlArgsForAddress(
  address: SimulatorAddress,
  args: readonly string[],
): ScopedSimctlCommand {
  return Object.freeze([
    'simctl',
    ...scopeSimctlArgs(address.simulatorSetPath, args),
  ]) as ScopedSimctlCommand;
}

export function buildSimctlArgsForDevice(
  device: DeviceInfo,
  args: readonly string[],
): ScopedSimctlCommand {
  return buildSimctlArgsForAddress(simulatorAddressFor(device), args);
}

type SimctlListedDevice = { udid?: string; state?: string };

/** The `state` value `simctl list devices -j` reports for a simulator that is turned off. */
export const SIMCTL_SHUTDOWN_STATE = 'Shutdown';

/** Whether a listed state means the simulator is off or on its way there. */
export function isSimctlStateOff(state: string | null): boolean {
  return state === SIMCTL_SHUTDOWN_STATE || state === 'Shutting Down';
}

/** Parses runtime-keyed device lists from `simctl list devices -j` output. */
export function readSimctlDevicesByRuntime(stdout: string): Record<string, SimctlListedDevice[]> {
  const payload = JSON.parse(stdout) as { devices?: Record<string, SimctlListedDevice[]> };
  return payload.devices ?? {};
}

/** The listed state of one simulator; null when the listing is unreadable or omits the device. */
export function readSimctlDeviceState(stdout: string, udid: string): string | null {
  try {
    for (const devices of Object.values(readSimctlDevicesByRuntime(stdout))) {
      const match = devices.find((entry) => entry.udid === udid);
      if (match) return match.state ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The literal `simctl get_app_container` prints on stdout when the app is installed but owns no
 * container in the requested domain — a system app has no `data` container — while still exiting 0.
 * It is the tool's own "no container" answer, not a path, so callers must never treat it as one.
 */
const SIMCTL_NULL_CONTAINER_PATH = '(null)';

/**
 * The container path `simctl get_app_container` printed, or `undefined` when it answered that no
 * container exists: an empty stdout or the `(null)` sentinel on an otherwise-successful exit. One
 * reader for every caller that turns that stdout into a host path, so the sentinel cannot be
 * mistaken for a directory at one site and handled at another.
 */
export function readSimctlContainerPath(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  if (!trimmed || trimmed === SIMCTL_NULL_CONTAINER_PATH) return undefined;
  return trimmed;
}

/**
 * A normalized absolute path that names one `.app` bundle. A parent such as `/Applications`
 * would select the processes of every app under it, so it is never a scope.
 */
function isAppBundlePath(candidate: string): boolean {
  return (
    path.isAbsolute(candidate) &&
    path.normalize(candidate) === candidate &&
    path.basename(candidate).length > '.app'.length &&
    candidate.endsWith('.app')
  );
}

/**
 * The install path `simctl get_app_container` names for an app, or `undefined` when the lookup
 * cannot name one: a failed lookup, the `(null)` sentinel, or a path that is not one `.app`
 * bundle. History and the live stream read it through this one reader, so neither can widen the
 * scope an unreadable path leaves.
 */
export async function resolveSimulatorAppContainerPath(
  appleTools: AppleToolHost,
  device: DeviceInfo,
  appBundleId: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const container = await appleTools.run(
    {
      tool: 'simctl',
      args: scopeSimctlArgsForDevice(device, ['get_app_container', device.id, appBundleId, 'app']),
      allowFailure: true,
      timeoutMs: 4_000,
    },
    signal,
  );
  const appPath = container.exitCode === 0 ? readSimctlContainerPath(container.stdout) : undefined;
  return appPath !== undefined && isAppBundlePath(appPath) ? appPath : undefined;
}

/**
 * Shows the Simulator window in the background. The booted device works without it, so no caller
 * waits for the window command, and its failure only warns.
 */
export function openIosSimulatorApp(
  runOpen: (command: { executable: string; args: string[]; timeoutMs: number }) => Promise<unknown>,
  signal?: AbortSignal,
): void {
  runOpen({ executable: 'open', args: ['-g', '-a', 'Simulator'], timeoutMs: 10_000 }).catch(
    async (error: unknown) => {
      if (signal?.aborted) return;
      const { emitDiagnostic } = await import('@agent-device/host-kit/diagnostics');
      emitDiagnostic({
        level: 'warn',
        phase: 'ios_simulator_window_failed',
        data: { error: normalizeError(error) },
      });
    },
  );
}
