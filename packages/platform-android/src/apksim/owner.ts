import { createHash } from 'node:crypto';
import path from 'node:path';
import { lstatIfPresent, unixSocketPathFits } from '@agent-device/host-kit/file';
import {
  ensureHostDirectorySync,
  hostHomeDirectoryFromEnv,
  linkHostFileSync,
  readHostDirectory,
  removeEmptyHostDirectory,
  unlinkHostFile,
} from '@agent-device/host-kit/host-file';
import {
  hostPlatform,
  readCurrentOwnerIdentity,
  type OwnerIdentity,
} from '@agent-device/host-kit/process';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { AppError } from '@agent-device/kernel/errors';
import {
  apksimDirectoryStat,
  assertApksimHome,
  endpointControl,
  controlUnavailable,
  openControlStream,
  socketListens,
  unavailableControl,
  type Control,
  type ControlStream,
} from './control.ts';

function ownerDir(base: string, owner: OwnerIdentity) {
  const id = createHash('sha256')
    .update(JSON.stringify([owner.pid, owner.startTime]))
    .digest('hex')
    .slice(0, 24);
  return path.join(base, '.ad-' + id);
}

function endpoint(root: string, owner: OwnerIdentity) {
  return path.join(ownerDir(path.dirname(path.dirname(root)), owner), path.basename(root));
}

/** The link this daemon registers is longer than the instance's own `control.sock` path. */
export function ownedEndpointFits(root: string): boolean {
  return unixSocketPathFits(endpoint(root, readCurrentOwnerIdentity()));
}

function sameSocket(root: string, link: string) {
  const socket = lstatIfPresent(path.join(root, 'control.sock'));
  const pinned = lstatIfPresent(link);
  return !!socket?.isSocket() && pinned?.dev === socket.dev && pinned.ino === socket.ino;
}

export function ownedApksimControl(root: string): Control {
  const link = endpoint(root, readCurrentOwnerIdentity());
  const send = endpointControl(link);
  return async (command, signal) => {
    await requireOwnedSocket(root, link, signal);
    return await send(command, signal);
  };
}

async function requireOwnedSocket(root: string, link: string, signal?: AbortSignal) {
  const socketPath = path.join(root, 'control.sock');
  const socket = lstatIfPresent(socketPath);
  if (!socket?.isSocket()) throw unavailableControl();
  if (sameSocket(root, link)) return socket;
  // An app that crashed or was killed leaves its socket file with no listener.
  if (!(await socketListens(socketPath, signal))) throw unavailableControl();
  throw new AppError('DEVICE_IN_USE', 'Another process owns this APKSim instance.');
}

export async function openOwnedApksimStream(
  root: string,
  command: string,
  signal?: AbortSignal,
): Promise<ControlStream> {
  const link = endpoint(root, readCurrentOwnerIdentity());
  await requireOwnedSocket(root, link, signal);
  return await openControlStream(link, command, signal);
}

/** Names the listener of the running app. Each launch binds a new one. */
export async function ownedApksimSocketId(root: string): Promise<string> {
  const { dev, ino } = await requireOwnedSocket(root, endpoint(root, readCurrentOwnerIdentity()));
  return `${dev}:${ino}`;
}

async function release(link: string) {
  await unlinkHostFile(link);
  await removeEmptyHostDirectory(path.dirname(link)).catch(() => undefined);
}

export function registerApksimOwner(root: string, owner: OwnerIdentity) {
  if (!owner.startTime) throw new AppError('COMMAND_FAILED', 'Cannot establish apksim ownership.');
  const link = endpoint(root, owner);
  const dir = path.dirname(link);
  const control = endpointControl(link);
  ensureHostDirectorySync(dir);
  if (!apksimDirectoryStat(dir)) throw unavailableControl();
  // This hard link pins the listener across daemon death and replacement of control.sock.
  linkHostFileSync(path.join(root, 'control.sock'), link);
  return {
    control,
    current: () => sameSocket(root, link),
    release: async () => await release(link).catch(() => undefined),
  };
}

export async function cleanupApksimForOwner(
  host: HostEnvironment,
  owner: OwnerIdentity,
): Promise<void> {
  const home = hostHomeDirectoryFromEnv(host.env);
  if (!home || !owner.startTime || hostPlatform() === 'win32') return;
  assertApksimHome(home);
  const storage = path.join(home, '.apksim');
  const dir = ownerDir(storage, owner);
  if (!apksimDirectoryStat(storage) || !apksimDirectoryStat(dir)) return;
  const entries = await readHostDirectory(dir, { withFileTypes: true });
  const results = await Promise.allSettled(
    entries
      .filter((entry) => entry.isSocket())
      .map(async (entry) => {
        const link = path.join(dir, entry.name);
        try {
          await endpointControl(link)('quit', AbortSignal.timeout(2000));
        } catch (error) {
          if (!controlUnavailable(error)) throw error;
        }
        await release(link);
      }),
  );
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}
