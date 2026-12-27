import { isApksimSerial } from '@agent-device/kernel/device';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import {
  isOwnerControlledDirectoryPath,
  isOwnerControlledDirectory,
  lstatIfPresent,
  unixSocketPathFits,
} from '@agent-device/host-kit/file';
import { hostHomeDirectory, realHostPathSync } from '@agent-device/host-kit/host-file';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

const APKSIM_REASONS = {
  // The named APKSim instance has no available app control socket.
  unavailable: { reason: 'android_apksim_control_unavailable' },
  // APKSim answered a control command with an error. The text is withheld, as it can hold app text.
  rejected: { reason: 'android_apksim_command_rejected' },
  // The attachment to the app ended, for example because its owner restarted it. Open the package again.
  staleAttachment: { reason: 'android_apksim_attachment_stale' },
  // The attached app is not running. Its owner can be restarting it, so nothing launched a copy.
  attachedAppStopped: { reason: 'android_apksim_attached_app_stopped' },
} as const satisfies ReasonTable<'android apksim'>;

const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const PREFIX = 'apksim:';

export function apksimInstance(serial: string): string | undefined {
  if (!isApksimSerial(serial)) return undefined;
  const name = serial.trim().slice(PREFIX.length);
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) {
    throw new AppError(
      'INVALID_ARGS',
      'Use --serial apksim:<instance> with a simple instance name.',
    );
  }
  return name;
}

export function apksimDirectoryStat(directory: string) {
  const stat = lstatIfPresent(directory);
  if (!stat) return undefined;
  if (!isOwnerControlledDirectory(stat))
    throw new AppError('COMMAND_FAILED', 'Untrusted APKSim directory.');
  return stat;
}

export function assertApksimHome(home: string): void {
  if (!isOwnerControlledDirectoryPath(home))
    throw new AppError('COMMAND_FAILED', 'Untrusted APKSim home.');
}

/** The instance directory parent under this home, or undefined before APKSim creates it. */
export function apksimRunDirectory(home: string): string | undefined {
  const storage = path.join(home, '.apksim');
  if (!lstatIfPresent(storage)) return undefined;
  assertApksimHome(home);
  const run = path.join(storage, 'run');
  return apksimDirectoryStat(storage) && apksimDirectoryStat(run) ? run : undefined;
}

export function instanceRoot(name: string): string {
  const home = hostHomeDirectory();
  assertApksimHome(home);
  const root = path.join(apksimRunDirectory(home) ?? path.join(home, '.apksim', 'run'), name);
  // Claims and ownership use the name, and a case-insensitive volume finds one directory by many.
  if (apksimDirectoryStat(root) && path.basename(realHostPathSync(root)) !== name)
    throw new AppError('INVALID_ARGS', 'The APKSim instance name does not match its directory.', {
      dispatched: 'no',
      hint: 'Use the upper and lower case letters that the devices command shows.',
    });
  return root;
}

export type Control = (command: string, signal?: AbortSignal) => Promise<Buffer>;

export function parseApksimJson(input: string | Buffer): unknown {
  try {
    return JSON.parse(input.toString());
  } catch {
    // SyntaxError can contain private app text. Let the caller reject the response shape.
    return undefined;
  }
}

export function unavailableControl(cause?: unknown) {
  return new AppError(
    'COMMAND_FAILED',
    'APKSim control unavailable. Open an app on the named instance.',
    { reason: APKSIM_REASONS.unavailable.reason, dispatched: 'no' },
    cause,
  );
}

export function staleAttachment() {
  return new AppError('DEVICE_IN_USE', 'The attachment to the running app ended.', {
    reason: APKSIM_REASONS.staleAttachment.reason,
    dispatched: 'no',
    hint: 'Another process restarted the app. Run open <package> to attach again.',
  });
}

export function attachedAppStopped() {
  return new AppError('DEVICE_IN_USE', 'The attached app is not running.', {
    reason: APKSIM_REASONS.attachedAppStopped.reason,
    dispatched: 'no',
    retriable: true,
    hint: 'Another process launched the app and may be restarting it. Retry when it runs again. To launch it with Agent Device instead, close the session first.',
  });
}

export function apksimControl(root: string): Control {
  return endpointControl(path.join(root, 'control.sock'));
}

export function isPongReply(reply: Buffer): boolean {
  return reply.toString().trim() === 'pong';
}

export function controlUnavailable(error: unknown): boolean {
  return error instanceof AppError && error.details?.reason === APKSIM_REASONS.unavailable.reason;
}

export function commandRejected(error: unknown): boolean {
  return error instanceof AppError && error.details?.reason === APKSIM_REASONS.rejected.reason;
}

function noListener(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')
  );
}

export function endpointControl(socketPath: string): Control {
  if (!unixSocketPathFits(socketPath)) {
    throw new AppError(
      'INVALID_ARGS',
      'The apksim socket path is too long. Use a shorter instance name.',
    );
  }
  return async (command, signal) => {
    signal?.throwIfAborted();
    if (command.includes('\0') || /[\r\n]/.test(command))
      throw new AppError('INVALID_ARGS', 'Invalid apksim control line.');
    const socket = net.createConnection({ path: socketPath, signal });
    socket.setTimeout(15000, () =>
      socket.destroy(new AppError('COMMAND_FAILED', 'apksim control timed out.')),
    );
    socket.end(command + '\n');
    try {
      return await readFrame(socket);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof AppError) throw error;
      if (noListener(error)) throw unavailableControl(error);
      throw new AppError(
        'COMMAND_FAILED',
        'Cannot reach apksim. Open an APK or installed package first.',
        undefined,
        error,
      );
    } finally {
      socket.destroy();
    }
  };
}

/** Connects without a command. Only a refused or missing socket counts as no listener. */
export async function socketListens(socketPath: string, signal?: AbortSignal): Promise<boolean> {
  const socket = net.createConnection({ path: socketPath, signal });
  socket.setTimeout(2000, () => socket.destroy(new Error('No answer from the APKSim socket.')));
  try {
    await once(socket, 'connect');
    return true;
  } catch (error) {
    signal?.throwIfAborted();
    return !noListener(error);
  } finally {
    socket.destroy();
  }
}

export type ControlStream = Readonly<{ chunks: AsyncIterable<Buffer>; close(): void }>;

/** Opens a reply without a byte count. The signal and the timeout cover only the header. */
export async function openControlStream(
  socketPath: string,
  command: string,
  signal?: AbortSignal,
): Promise<ControlStream> {
  signal?.throwIfAborted();
  const socket = net.createConnection({ path: socketPath });
  const close = () => void socket.destroy();
  signal?.addEventListener('abort', close, { once: true });
  socket.setTimeout(15000, close);
  // Keep the write side open: APKSim ends the stream when the client half-closes.
  socket.write(command + '\n');
  const source: AsyncIterator<Buffer> = socket[Symbol.asyncIterator]();
  try {
    const header = await readHeaderLine(source).catch((error: unknown) => {
      throw error instanceof AppError ? error : unavailableControl(error);
    });
    signal?.throwIfAborted();
    if (!header) throw unavailableControl();
    if (header.line !== 'STREAM') throw invalidFrame();
    socket.setTimeout(0);
    return { chunks: streamChunks(header.remainder, source), close };
  } catch (error) {
    close();
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', close);
  }
}

async function* streamChunks(remainder: Buffer, source: AsyncIterator<Buffer>) {
  if (remainder.length) yield remainder;
  while (true) {
    // An app that dies resets the socket, so a read error ends the stream as EOF does.
    const next = await source.next().catch(() => undefined);
    if (!next || next.done) return;
    yield next.value;
  }
}

/** Returns undefined when the socket ends before any byte. */
async function readHeaderLine(source: AsyncIterator<Buffer>) {
  let header = Buffer.alloc(0);
  while (true) {
    const next = await source.next();
    if (next.done) {
      if (header.length) throw invalidFrame();
      return undefined;
    }
    const chunk = next.value;
    const newline = chunk.indexOf(10);
    const end = newline < 0 ? chunk.length : newline;
    header = Buffer.concat([header, chunk.subarray(0, Math.min(end, 33 - header.length))]);
    if (header.subarray(0, 4).toString() === 'ERR ') throw rejectedCommand();
    if (header.length > 32) throw invalidFrame();
    if (newline < 0) continue;
    return { line: header.toString(), remainder: chunk.subarray(newline + 1) };
  }
}

async function readHeader(source: AsyncIterator<Buffer>) {
  const header = await readHeaderLine(source);
  const length = Number(/^OK ([0-9]+)$/.exec(header?.line ?? '')?.[1]);
  if (!header || !(length <= MAX_FRAME_BYTES)) throw invalidFrame();
  return { length, remainder: header.remainder };
}

async function readFrame(socket: net.Socket): Promise<Buffer> {
  const source: AsyncIterator<Buffer> = socket[Symbol.asyncIterator]();
  const { length, remainder } = await readHeader(source);
  const chunks = [remainder];
  let received = remainder.length;
  while (received < length) {
    const next = await source.next();
    if (next.done) throw invalidFrame();
    chunks.push(next.value);
    received += next.value.length;
  }
  if (received !== length) throw invalidFrame();
  return Buffer.concat(chunks, length);
}

// An ERR reply has no byte count. Its message can repeat private app text, so it is never read.
function rejectedCommand(): AppError {
  return new AppError('COMMAND_FAILED', 'apksim rejected the command.', {
    reason: APKSIM_REASONS.rejected.reason,
    dispatched: 'unknown',
  });
}

function invalidFrame(): AppError {
  return new AppError('COMMAND_FAILED', 'Invalid or incomplete apksim control response.');
}
