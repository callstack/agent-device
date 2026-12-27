import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  lstatIfPresent,
  tryAcquireProcessLock,
  unixSocketPathFits,
  withProcessLock,
  type ProcessLockRelease,
} from '@agent-device/host-kit/file';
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
  staleAttachment,
  unavailableControl,
  type Control,
  type ControlStream,
} from './control.ts';
import { showsPackage } from './views.ts';

const LAUNCHED = '.ad-';
// Cleanup by an older CLI quits every socket under LAUNCHED, so an attached app needs another name.
const ATTACHED = '.at-';
type LinkKind = typeof LAUNCHED | typeof ATTACHED;

function ownerDir(base: string, owner: OwnerIdentity, kind: LinkKind) {
  const id = createHash('sha256')
    .update(JSON.stringify([owner.pid, owner.startTime]))
    .digest('hex')
    // An attached link then never needs more bytes than the launched link of the same instance.
    .slice(0, kind === ATTACHED ? 20 : 24);
  return path.join(base, kind + id);
}

function storageOf(root: string) {
  return path.dirname(path.dirname(root));
}

function linkOf(root: string, owner: OwnerIdentity, kind: LinkKind, name: string) {
  return path.join(ownerDir(storageOf(root), owner, kind), name);
}

function launchedLink(root: string) {
  return linkOf(root, readCurrentOwnerIdentity(), LAUNCHED, path.basename(root));
}

/** Each pin has its own link, so a new one never replaces a link that is in use. */
function attachedName(pin: number) {
  return (pin % 36 ** 4).toString(36).padStart(4, '0');
}

/** The link this daemon registers is longer than the instance's own `control.sock` path. */
export function ownedEndpointFits(root: string): boolean {
  return unixSocketPathFits(launchedLink(root));
}

function sameSocket(root: string, link: string) {
  const socket = lstatIfPresent(path.join(root, 'control.sock'));
  const pinned = lstatIfPresent(link);
  return !!socket?.isSocket() && pinned?.dev === socket.dev && pinned.ino === socket.ino;
}

/** The app of another process that this daemon is attached to when the command runs. */
export type Attachment = () => ApksimRegistration | undefined;

/** Controls the app that this daemon launched or attached to. */
export function ownedApksimControl(root: string, attachment: Attachment): Control {
  // A link that cannot fit fails the binding, before a request changes the instance.
  endpointControl(launchedLink(root));
  return async (command, signal) => {
    const { link } = await requireOwnedSocket(root, attachment(), signal);
    return await endpointControl(link)(command, signal);
  };
}

async function requireOwnedSocket(
  root: string,
  attached: ApksimRegistration | undefined,
  signal?: AbortSignal,
) {
  const socketPath = path.join(root, 'control.sock');
  const socket = lstatIfPresent(socketPath);
  if (!socket?.isSocket()) throw unavailableControl();
  const launched = launchedLink(root);
  if (sameSocket(root, launched)) return { link: launched, socket };
  if (attached?.current()) return { link: attached.link, socket };
  // An app that crashed or was killed leaves its socket file with no listener.
  if (!(await socketListens(socketPath, signal))) throw unavailableControl();
  if (attached) throw staleAttachment();
  throw new AppError('DEVICE_IN_USE', 'Another process owns this APKSim instance.');
}

export async function openOwnedApksimStream(
  root: string,
  attachment: Attachment,
  command: string,
  signal?: AbortSignal,
): Promise<ControlStream> {
  const { link } = await requireOwnedSocket(root, attachment(), signal);
  return await openControlStream(link, command, signal);
}

/** Names the listener of the running app. Each launch binds a new one. */
export async function ownedApksimSocketId(root: string, attachment: Attachment): Promise<string> {
  const { socket } = await requireOwnedSocket(root, attachment());
  return `${socket.dev}:${socket.ino}`;
}

async function release(link: string) {
  await unlinkHostFile(link);
  await removeEmptyHostDirectory(path.dirname(link)).catch(() => undefined);
}

export type ApksimRegistration = ReturnType<typeof registerApksimOwner>;

export function registerApksimOwner(
  root: string,
  owner: OwnerIdentity,
  kind: LinkKind = LAUNCHED,
  name = path.basename(root),
) {
  if (!owner.startTime) throw new AppError('COMMAND_FAILED', 'Cannot establish apksim ownership.');
  const link = linkOf(root, owner, kind, name);
  const dir = path.dirname(link);
  const control = endpointControl(link);
  ensureHostDirectorySync(dir);
  if (!apksimDirectoryStat(dir)) throw unavailableControl();
  // This hard link pins the listener across daemon death and replacement of control.sock.
  linkHostFileSync(path.join(root, 'control.sock'), link);
  return {
    control,
    link,
    current: () => sameSocket(root, link),
    release: async () => await release(link).catch(() => undefined),
  };
}

/**
 * Reserves the instance in the storage that every daemon of this user shares. A launch holds it until
 * its app is registered, so an attach never takes that app for a foreign one.
 */
export function reserveApksim(root: string): ProcessLockRelease {
  const attempt = tryAcquireProcessLock({
    // The lock helper guards `x.lock` with `x.reclaim.lock`, and `x.reclaim` is a valid instance name.
    lockDirPath: path.join(storageOf(root), `.open-${path.basename(root)}.instance.lock`),
    owner: { ...readCurrentOwnerIdentity(), acquiredAtMs: Date.now() },
  });
  if (attempt.status === 'acquired') return attempt.acquisition.release;
  throw new AppError(
    'DEVICE_IN_USE',
    'Another open or install is in progress on this apksim instance.',
    {
      dispatched: 'no',
      retriable: true,
      hint: 'Retry after it finishes.',
    },
  );
}

/**
 * Pins the listener of an app that no daemon launched. Returns undefined when the instance runs no
 * app, another package or an app of a daemon.
 */
export async function pinForeignApksim(
  root: string,
  pin: number,
  packageName: string,
  signal: AbortSignal,
): Promise<ApksimRegistration | undefined> {
  if (!(await socketListens(path.join(root, 'control.sock'), signal))) return undefined;
  let app: ApksimRegistration | undefined;
  let accepted = false;
  try {
    accepted = await withProcessLock({
      acquire: async () => reserveApksim(root),
      task: async () => {
        const owner = readCurrentOwnerIdentity();
        app = registerApksimOwner(root, owner, ATTACHED, attachedName(pin));
        // Every check reads the pinned socket, so a restart cannot swap the app that they describe.
        return (
          app.current() &&
          lstatIfPresent(app.link)?.uid === apksimDirectoryStat(root)?.uid &&
          !(await launchedByDaemon(root)) &&
          (await showsPackage(app.control, packageName, signal))
        );
      },
    });
    return accepted ? app : undefined;
  } finally {
    if (!accepted) await app?.release();
  }
}

/** A daemon that crashed leaves its app to `daemon stop --clean`, so no other daemon attaches to it. */
async function launchedByDaemon(root: string): Promise<boolean> {
  const storage = storageOf(root);
  return (await readHostDirectory(storage)).some(
    (name) =>
      name.startsWith(LAUNCHED) && sameSocket(root, path.join(storage, name, path.basename(root))),
  );
}

export async function cleanupApksimForOwner(
  host: HostEnvironment,
  owner: OwnerIdentity,
): Promise<void> {
  const home = hostHomeDirectoryFromEnv(host.env);
  if (!home || !owner.startTime || hostPlatform() === 'win32') return;
  assertApksimHome(home);
  const storage = path.join(home, '.apksim');
  if (!apksimDirectoryStat(storage)) return;
  const results = await Promise.allSettled([
    releaseLinks(ownerDir(storage, owner, ATTACHED), release),
    releaseLinks(ownerDir(storage, owner, LAUNCHED), async (link) => {
      try {
        await endpointControl(link)('quit', AbortSignal.timeout(2000));
      } catch (error) {
        if (!controlUnavailable(error)) throw error;
      }
      await release(link);
    }),
  ]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

async function releaseLinks(dir: string, work: (link: string) => Promise<void>): Promise<void> {
  if (!apksimDirectoryStat(dir)) return;
  const entries = await readHostDirectory(dir, { withFileTypes: true });
  const results = await Promise.allSettled(
    entries
      .filter((entry) => entry.isSocket())
      .map(async (entry) => await work(path.join(dir, entry.name))),
  );
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}
