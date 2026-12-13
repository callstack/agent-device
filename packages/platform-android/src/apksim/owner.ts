import { createHash } from 'node:crypto';
import path from 'node:path';
import { lstatIfPresent, publishFileSync, readFileIdentity } from '@agent-device/host-kit/file';
import {
  hostHomeDirectoryFromEnv,
  readHostDirectory,
  unlinkHostFile,
} from '@agent-device/host-kit/host-file';
import { readCurrentOwnerIdentity, type OwnerIdentity } from '@agent-device/host-kit/process';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { AppError } from '@agent-device/kernel/errors';
import { apksimControl, unavailableControl, type Control } from './control.ts';

function ownerMarker(root: string, owner: OwnerIdentity): string | undefined {
  const socket = path.join(root, 'control.sock');
  if (!owner.startTime || !lstatIfPresent(socket)?.isSocket()) return undefined;
  const identity = readFileIdentity(socket);
  if (!identity) return undefined;
  const token = createHash('sha256')
    .update(JSON.stringify([owner.pid, owner.startTime, identity]))
    .digest('hex');
  return path.join(root, '.agent-device-' + token);
}

export function ownedApksimControl(root: string): Control {
  const send = apksimControl(root);
  const owner = readCurrentOwnerIdentity();
  return async (command, signal) => {
    const marker = ownerMarker(root, owner);
    if (!marker) throw unavailableControl();
    if (!lstatIfPresent(marker)?.isFile())
      throw new AppError('DEVICE_IN_USE', 'Another process owns this APKSim instance.');
    return await send(command, signal);
  };
}

export function registerApksimOwner(root: string, owner: OwnerIdentity) {
  const destination = ownerMarker(root, owner);
  if (!destination) throw new AppError('COMMAND_FAILED', 'Cannot establish apksim ownership.');
  publishFileSync({ destination, contents: '', mode: 0o600 });
  return {
    current: () =>
      ownerMarker(root, owner) === destination && !!lstatIfPresent(destination)?.isFile(),
    release: async () => await unlinkHostFile(destination).catch(() => undefined),
  };
}

export async function cleanupApksimForOwner(
  host: HostEnvironment,
  owner: OwnerIdentity,
): Promise<void> {
  const home = hostHomeDirectoryFromEnv(host.env);
  if (!home || !owner.startTime) return;
  const run = path.join(home, '.apksim', 'run');
  if (!lstatIfPresent(run)?.isDirectory()) return;
  const instances = await readHostDirectory(run, { withFileTypes: true });
  await Promise.all(
    instances
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const root = path.join(run, entry.name);
        const marker = ownerMarker(root, owner);
        if (!marker || !lstatIfPresent(marker)?.isFile()) return;
        try {
          await apksimControl(root)('quit', AbortSignal.timeout(2000));
        } catch (error) {
          const cause = error instanceof AppError ? error.cause : undefined;
          const unreachable =
            cause instanceof Error &&
            'code' in cause &&
            (cause.code === 'ECONNREFUSED' || cause.code === 'ENOENT');
          if (!unreachable) throw error;
        } finally {
          await unlinkHostFile(marker).catch(() => undefined);
        }
      }),
  );
}
