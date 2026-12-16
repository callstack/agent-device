import path from 'node:path';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import { isOwnerControlledDirectory, lstatIfPresent } from '@agent-device/host-kit/file';
import { readHostDirectory } from '@agent-device/host-kit/host-file';
import { hostPlatform } from '@agent-device/host-kit/process';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { asAppError } from '@agent-device/kernel/errors';
import { apksimControl, apksimInstance, apksimRunDirectory, isPongReply } from './control.ts';
import { ownedEndpointFits } from './owner.ts';

const PING_TIMEOUT_MS = 500;

/**
 * The instances in the APKSim storage under `home`. It never runs the Android CLI, which can
 * download the simulator. Damaged storage lists no instances, and an instance that cannot be read
 * is left out, so neither can fail discovery of other devices.
 */
export async function listApksimInstances(
  home: string | undefined,
  scope: PlatformRequestScope,
  allowlist?: ReadonlySet<string>,
): Promise<DeviceInfo[]> {
  if (home === undefined || hostPlatform() === 'win32') return [];
  const storage = await readStorage(home, scope);
  if (!storage) return [];
  const { run, names } = storage;
  const rows = await Promise.all(
    names
      .filter(
        (name) => isSelectableName(name) && (!allowlist || allowlist.has(instanceSerial(name))),
      )
      .sort()
      .map(async (name) => await readInstance(path.join(run, name), scope.signal)),
  );
  return rows.filter((row) => row !== undefined);
}

async function readStorage(home: string, scope: PlatformRequestScope) {
  try {
    const run = apksimRunDirectory(home);
    return run ? { run, names: await readHostDirectory(run) } : undefined;
  } catch (error) {
    scope.signal.throwIfAborted();
    scope.diagnostics.emit({
      level: 'warn',
      phase: 'android_apksim_inventory_failed',
      data: { code: asAppError(error).code },
    });
    return undefined;
  }
}

async function readInstance(root: string, signal: AbortSignal): Promise<DeviceInfo | undefined> {
  try {
    if (!isUsableRoot(root)) return undefined;
    const name = path.basename(root);
    return {
      platform: 'android',
      id: instanceSerial(name),
      name,
      kind: 'simulator',
      target: 'mobile',
      booted: await answersPing(root, signal),
    };
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

function instanceSerial(name: string): string {
  return `apksim:${name}`;
}

function isSelectableName(name: string): boolean {
  try {
    return apksimInstance(instanceSerial(name)) === name;
  } catch {
    return false;
  }
}

function isUsableRoot(root: string): boolean {
  const stat = lstatIfPresent(root);
  // Binding fails when the daemon's link to the socket cannot fit.
  return !!stat && isOwnerControlledDirectory(stat) && ownedEndpointFits(root);
}

/** A killed engine leaves its socket behind, and a hung engine accepts a connection without a reply. */
async function answersPing(root: string, signal: AbortSignal): Promise<boolean> {
  if (!lstatIfPresent(path.join(root, 'control.sock'))?.isSocket()) return false;
  try {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(PING_TIMEOUT_MS)]);
    return isPongReply(await apksimControl(root)('ping', timeout));
  } catch {
    signal.throwIfAborted();
    return false;
  }
}
