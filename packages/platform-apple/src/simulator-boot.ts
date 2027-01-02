import path from 'node:path';
import type { DeviceBootObservation } from '@agent-device/contracts/device-boot';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import { runCmd } from '@agent-device/host-kit/command';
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
  const bootedAtMs = await readNewestBootMs(pids, device);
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
  device: DeviceInfo,
): Promise<number | undefined> {
  const [
    { posixStartTimeMs, readProcessIdentities },
    { hostAccountHomeDirectory, realHostPathSync },
    { simulatorAddressFor },
  ] = await Promise.all([
    import('@agent-device/host-kit/process'),
    import('@agent-device/host-kit/host-file'),
    import('./core/simctl.ts'),
  ]);
  const { udid, simulatorSetPath } = simulatorAddressFor(device);
  // CoreSimulator keeps the default set under the account home even when the CLI overrides HOME.
  let setPath = simulatorSetPath;
  if (!setPath) {
    const home = hostAccountHomeDirectory();
    if (!home) return undefined;
    setPath = path.join(home, 'Library/Developer/CoreSimulator/Devices');
  }
  const identities = await readProcessIdentities(pids, { timeoutMs: BOOT_PROBE_TIMEOUT_MS });
  const nowMs = Date.now();
  const suffix = path.sep + path.join(udid, 'data/var/run/launchd_bootstrap.plist');
  let canonicalSet: string | undefined;
  const matchesSet = (observed: string) => {
    if (observed === setPath) return true;
    try {
      canonicalSet ??= realHostPathSync(setPath);
      return realHostPathSync(observed) === canonicalSet;
    } catch {
      return false;
    }
  };
  let newest: number | undefined;
  for (const { command, startTime } of identities.values()) {
    if (!command || !startTime) continue;
    const observed = launchdSimulatorSet(command, suffix);
    if (!observed || !matchesSet(observed)) continue;
    const startedAtMs = posixStartTimeMs(startTime);
    // A boot that begins after this instant is a host clock that moved underneath the probe, which
    // proves nothing about the device; the caller stays as cautious as it was before the probe.
    if (startedAtMs === undefined || startedAtMs > nowMs) continue;
    if (newest === undefined || startedAtMs > newest) newest = startedAtMs;
  }
  return newest;
}

function launchdSimulatorSet(command: string, suffix: string): string | undefined {
  const [, executable, args] = /^(\S+)\s+(?:-c\s+)?(.+)$/.exec(command.trim()) ?? [];
  if (!executable || !args || path.basename(executable) !== SIMULATOR_LAUNCHD_PROCESS)
    return undefined;
  const end = args.indexOf(suffix);
  if (end <= 0 || !/^($|\s)/.test(args.slice(end + suffix.length))) return undefined;
  return args.slice(0, end);
}
