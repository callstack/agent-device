import { isApksimSerial } from '@agent-device/kernel/device';
import net from 'node:net';
import path from 'node:path';
import {
  isOwnerControlledDirectoryPath,
  isOwnerControlledDirectory,
  lstatIfPresent,
  unixSocketPathFits,
} from '@agent-device/host-kit/file';
import { hostHomeDirectory } from '@agent-device/host-kit/host-file';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

const APKSIM_REASONS = {
  // The named APKSim instance has no available app control socket.
  unavailable: { reason: 'android_apksim_control_unavailable' },
  // APKSim answered a control command with an error. The text is withheld, as it can hold app text.
  rejected: { reason: 'android_apksim_command_rejected' },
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

export function instanceRoot(name: string): string {
  const home = hostHomeDirectory();
  assertApksimHome(home);
  let current = home;
  for (const segment of ['.apksim', 'run', name]) {
    current = path.join(current, segment);
    apksimDirectoryStat(current);
  }
  return current;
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

export function apksimControl(root: string): Control {
  return endpointControl(path.join(root, 'control.sock'));
}

export function controlUnavailable(error: unknown): boolean {
  return error instanceof AppError && error.details?.reason === APKSIM_REASONS.unavailable.reason;
}

export function commandRejected(error: unknown): boolean {
  return error instanceof AppError && error.details?.reason === APKSIM_REASONS.rejected.reason;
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
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')
      ) {
        throw unavailableControl(error);
      }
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

async function readHeader(source: AsyncIterator<Buffer>) {
  let header = Buffer.alloc(0);
  while (true) {
    const next = await source.next();
    if (next.done) throw invalidFrame();
    const chunk = next.value;
    const newline = chunk.indexOf(10);
    const end = newline < 0 ? chunk.length : newline;
    header = Buffer.concat([header, chunk.subarray(0, Math.min(end, 33 - header.length))]);
    if (header.subarray(0, 4).toString() === 'ERR ') throw rejectedCommand();
    if (header.length > 32) throw invalidFrame();
    if (newline < 0) continue;
    const length = Number(/^OK ([0-9]+)$/.exec(header.toString())?.[1]);
    if (!(length <= MAX_FRAME_BYTES)) throw invalidFrame();
    return { length, remainder: chunk.subarray(newline + 1) };
  }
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
