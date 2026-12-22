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
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { AppError, errorMessage } from '@agent-device/kernel/errors';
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
// Cleanup quits every socket under LAUNCHED. An attached app belongs to another process, so its
// link has its own directory. The names have one length, so one path check covers both.
const ATTACHED = '.at-';
type Hold = typeof LAUNCHED | typeof ATTACHED;

function ownerDir(base: string, owner: OwnerIdentity, hold: Hold) {
  const id = createHash('sha256')
    .update(JSON.stringify([owner.pid, owner.startTime]))
    .digest('hex')
    .slice(0, 24);
  return path.join(base, hold + id);
}

function launchedLink(root: string) {
  const dir = ownerDir(storageOf(root), readCurrentOwnerIdentity(), LAUNCHED);
  return path.join(dir, path.basename(root));
}

function storageOf(root: string) {
  return path.dirname(path.dirname(root));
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

type Attachment = { packageName: string; link?: string };
const attachmentSlot = Symbol('apksim-attachments');

/**
 * `byRoot` holds the attachment that an open committed for each instance directory. Only this record
 * lets a command reach an app that another process launched. A detach drops only its link, so a
 * repeated close still finds the app that it may leave running. `links` holds every link on disk.
 */
function attached() {
  return runtimeSlot(attachmentSlot, () => ({
    byRoot: new Map<string, Attachment>(),
    links: new Set<string>(),
    pins: 0,
  }));
}

/** The app this daemon attached to. It has no link after a detach or after its owner restarted it. */
export function apksimAttachment(root: string): Attachment | undefined {
  const attachment = attached().byRoot.get(root);
  if (!attachment?.link || sameSocket(root, attachment.link)) return attachment;
  return { packageName: attachment.packageName };
}

/** Controls the app this daemon launched or attached to. */
export function ownedApksimControl(root: string): Control {
  const launched = launchedLink(root);
  const launchedControl = endpointControl(launched);
  return async (command, signal) => {
    const { link } = await requireOwnedSocket(root, signal);
    const control = link === launched ? launchedControl : endpointControl(link);
    return await control(command, signal);
  };
}

async function requireOwnedSocket(root: string, signal?: AbortSignal) {
  const socketPath = path.join(root, 'control.sock');
  const socket = lstatIfPresent(socketPath);
  if (!socket?.isSocket()) throw unavailableControl();
  const launched = launchedLink(root);
  if (sameSocket(root, launched)) return { link: launched, socket };
  const attachment = apksimAttachment(root);
  if (attachment?.link) return { link: attachment.link, socket };
  // An app that crashed or was killed leaves its socket file with no listener.
  if (!(await socketListens(socketPath, signal))) throw unavailableControl();
  if (attachment) throw staleAttachment();
  throw new AppError('DEVICE_IN_USE', 'Another process owns this APKSim instance.');
}

export async function openOwnedApksimStream(
  root: string,
  command: string,
  signal?: AbortSignal,
): Promise<ControlStream> {
  const { link } = await requireOwnedSocket(root, signal);
  return await openControlStream(link, command, signal);
}

/** Names the listener of the running app. Each launch binds a new one. */
export async function ownedApksimSocketId(root: string): Promise<string> {
  const { socket } = await requireOwnedSocket(root);
  const { dev, ino } = socket;
  return `${dev}:${ino}`;
}

async function release(link: string) {
  await unlinkHostFile(link);
  await removeEmptyHostDirectory(path.dirname(link)).catch(() => undefined);
}

function pin(root: string, owner: OwnerIdentity, hold: Hold, name: string) {
  if (!owner.startTime) throw new AppError('COMMAND_FAILED', 'Cannot establish apksim ownership.');
  const dir = ownerDir(storageOf(root), owner, hold);
  const link = path.join(dir, name);
  const control = endpointControl(link);
  ensureHostDirectorySync(dir);
  if (!apksimDirectoryStat(dir)) throw unavailableControl();
  // This hard link pins the listener across daemon death and replacement of control.sock.
  linkHostFileSync(path.join(root, 'control.sock'), link);
  return { control, link };
}

export function registerApksimOwner(root: string, owner: OwnerIdentity) {
  const { control, link } = pin(root, owner, LAUNCHED, path.basename(root));
  return {
    control,
    current: () => sameSocket(root, link),
    release: async () => await release(link).catch(() => undefined),
  };
}

/**
 * Pins the listener of an app that another process launched, or returns undefined when the instance
 * runs another package or a daemon launched its app. No other command reaches the app before
 * `commit`, and an earlier attachment stays on record until then.
 */
export async function pinForeignApksim(root: string, packageName: string, signal: AbortSignal) {
  if (await launchedByDaemon(root)) return undefined;
  // A name of its own keeps this pin apart from every link that an attachment still uses. It is
  // short because the path of a Unix socket is.
  const name = (attached().pins++).toString(36);
  const { control, link } = pin(root, readCurrentOwnerIdentity(), ATTACHED, name);
  attached().links.add(link);
  const discard = async () => await unpin(link);
  try {
    // Every check reads the pinned socket, so a restart cannot swap the app that they describe.
    if (
      sameSocket(root, link) &&
      lstatIfPresent(link)?.uid === apksimDirectoryStat(root)?.uid &&
      (await showsPackage(control, packageName, signal)) &&
      !(await launchedByDaemon(root))
    ) {
      const commit = async () => await recordAttachment(root, { packageName, link });
      return { control, commit, discard };
    }
  } catch (error) {
    await discard();
    throw error;
  }
  await discard();
  return undefined;
}

/** Replaces the attachment of the instance. A record without a link lets go of the app. */
export async function recordAttachment(root: string, next?: Attachment): Promise<void> {
  const { byRoot } = attached();
  const earlier = byRoot.get(root);
  if (next) byRoot.set(root, next);
  else byRoot.delete(root);
  if (earlier?.link) await unpin(earlier.link);
}

/** A link that stays on disk grants nothing, so its removal can wait for the daemon shutdown. */
async function unpin(link: string): Promise<void> {
  try {
    await releaseAttached(link);
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_apksim_detach_failed',
      data: { error: errorMessage(error) },
    });
  }
}

async function releaseAttached(link: string): Promise<void> {
  if (lstatIfPresent(link)) await release(link);
  attached().links.delete(link);
}

export async function detachAllApksim(): Promise<void> {
  attached().byRoot.clear();
  await settleAll([...attached().links].map(releaseAttached));
}

/** Waits for all the work, then reports the first failure. */
export async function settleAll(work: readonly Promise<unknown>[]): Promise<void> {
  for (const result of await Promise.allSettled(work))
    if (result.status === 'rejected') throw result.reason;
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
  await settleAll([
    forEachHeld(ownerDir(storage, owner, ATTACHED), release),
    forEachHeld(ownerDir(storage, owner, LAUNCHED), async (link) => {
      try {
        await endpointControl(link)('quit', AbortSignal.timeout(2000));
      } catch (error) {
        if (!controlUnavailable(error)) throw error;
      }
      await release(link);
    }),
  ]);
}

async function forEachHeld(dir: string, work: (link: string) => Promise<void>): Promise<void> {
  if (!apksimDirectoryStat(dir)) return;
  const entries = await readHostDirectory(dir, { withFileTypes: true });
  await settleAll(
    entries
      .filter((entry) => entry.isSocket())
      .map(async (entry) => await work(path.join(dir, entry.name))),
  );
}
