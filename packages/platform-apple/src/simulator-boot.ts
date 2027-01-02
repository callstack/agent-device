import path from 'node:path';
import type { DeviceBootObservation } from '@agent-device/contracts/device-boot';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import { runCmd } from '@agent-device/host-kit/command';
import { hostHomeDirectory } from '@agent-device/host-kit/host-file';
import { simulatorAddressFor } from './core/simctl.ts';

/**
 * CoreSimulator runs exactly one `launchd_sim` per booted device, naming that device's
 * `data/var/run/launchd_bootstrap.plist` in its arguments. The process therefore IS the boot: its
 * start time is when this incarnation of the device began, on the host clock, and no booted
 * simulator is missing it.
 */
const SIMULATOR_LAUNCHD_PROCESS = 'launchd_sim';

/** The probe answers in tens of milliseconds and must not become the reason an `open` waits. */
const BOOT_PROBE_TIMEOUT_MS = 2_000;

export async function observeSimulatorBootTimeMs(
  device: DeviceInfo,
): Promise<DeviceBootObservation> {
  if (!isIosFamily(device) || device.kind !== 'simulator') {
    return { observed: false, reason: 'unsupported-device' };
  }
  const pids = await readLaunchdSimPids();
  if (pids.length === 0) return { observed: false, reason: 'unobserved' };
  const { udid, simulatorSetPath } = simulatorAddressFor(device);
  const setPath =
    simulatorSetPath ?? path.join(hostHomeDirectory(), 'Library/Developer/CoreSimulator/Devices');
  const bootstrap = path.join(setPath, udid, 'data/var/run/launchd_bootstrap.plist');
  const bootedAtMs = await readNewestBootMs(pids, bootstrap);
  return bootedAtMs === undefined
    ? { observed: false, reason: 'unobserved' }
    : { observed: true, bootedAtMs };
}

async function readLaunchdSimPids(): Promise<number[]> {
  try {
    const result = await runCmd('/usr/bin/pgrep', ['-x', SIMULATOR_LAUNCHD_PROCESS], {
      allowFailure: true,
      timeoutMs: BOOT_PROBE_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) return [];
    return result.stdout
      .split('\n')
      .map((line) => Number.parseInt(line.trim(), 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

/** The newest boot among the processes naming this device's Simulator bootstrap. */
async function readNewestBootMs(
  pids: readonly number[],
  bootstrap: string,
): Promise<number | undefined> {
  const { posixStartTimeMs, readProcessIdentities } =
    await import('@agent-device/host-kit/process');
  const identities = await readProcessIdentities(pids, { timeoutMs: BOOT_PROBE_TIMEOUT_MS });
  const nowMs = Date.now();
  let newest: number | undefined;
  for (const { command, startTime } of identities.values()) {
    if (!command || !startTime || !isLaunchdSimForDevice(command, bootstrap)) continue;
    const startedAtMs = posixStartTimeMs(startTime);
    // A boot that begins after this instant is a host clock that moved underneath the probe, which
    // proves nothing about the device; the caller stays as cautious as it was before the probe.
    if (startedAtMs === undefined || startedAtMs > nowMs) continue;
    if (newest === undefined || startedAtMs > newest) newest = startedAtMs;
  }
  return newest;
}

function isLaunchdSimForDevice(command: string, bootstrap: string): boolean {
  const [executable] = command.trim().split(/\s+/, 1);
  return (
    executable !== undefined &&
    executable.split('/').pop() === SIMULATOR_LAUNCHD_PROCESS &&
    command.trimEnd().endsWith(` ${bootstrap}`)
  );
}
