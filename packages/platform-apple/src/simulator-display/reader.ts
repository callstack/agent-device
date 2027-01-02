import type { DeviceRotation } from '@agent-device/contracts/device';
import { hasPngSignature } from '@agent-device/capture-kit/png';
import { runCmdBackground } from '@agent-device/host-kit/command';
import { createRequestCanceledError } from '@agent-device/kernel/errors';

import type { SimulatorAddress } from '../core/simctl.ts';
import { panelContentRotation } from '../core/display-inventory.ts';

const MAGIC = Buffer.from('ADP1');
export class DisplayMiss extends Error {
  readonly reason:
    | 'invalid-frame'
    | 'stale-display'
    | 'unsupported-layout'
    | 'spawn-failed'
    | 'pipe-closed'
    | 'read-timeout'
    | 'preparing'
    | 'cooldown';
  constructor(reason: DisplayMiss['reason']) {
    super(reason);
    this.reason = reason;
  }
}

export type DisplayFrame = Readonly<{ png: Buffer; displayRotation: DeviceRotation }>;

function readFrameHeader(header: Buffer, sequence: number) {
  if (
    header.length !== 32 ||
    !header.subarray(0, 4).equals(MAGIC) ||
    header.readUInt32BE(4) !== sequence
  ) {
    throw new DisplayMiss('invalid-frame');
  }
  const size = header.readUInt32BE(8);
  if (size === 0) return undefined;
  if (size === 0xffffffff) throw new DisplayMiss('stale-display');
  if (size === 0xfffffffe) throw new DisplayMiss('unsupported-layout');
  const turn = header.readUInt32BE(24);
  const displayRotation = panelContentRotation(`rot${turn * 90}`);
  if (size < 57 || size > 32 * 1024 * 1024 || !displayRotation)
    throw new DisplayMiss('invalid-frame');
  return { size, displayRotation };
}

function acceptFrame(
  header: NonNullable<ReturnType<typeof readFrameHeader>>,
  png: Buffer,
): DisplayFrame {
  if (png.length !== header.size || !hasPngSignature(png)) throw new DisplayMiss('invalid-frame');
  return { png, displayRotation: header.displayRotation };
}

export type DisplayReader = ReturnType<typeof startDisplayReader>;

export function startDisplayReader(
  binary: string,
  developerDir: string,
  { udid, simulatorSetPath }: SimulatorAddress,
) {
  const lifetime = new AbortController();
  const { child, wait } = runCmdBackground(
    binary,
    simulatorSetPath ? [developerDir, udid, simulatorSetPath] : [developerDir, udid],
    {
      stdio: ['pipe', 'pipe', 'ignore'],
      captureOutput: false,
      allowFailure: true,
      signal: lifetime.signal,
      kill: { signal: 'SIGTERM', graceMs: 200 },
    },
  );
  const input = child.stdin;
  const output = child.stdout;
  let sequence = 0;
  let pending: ((error: Error) => void) | undefined;
  const disconnect = () => {
    pending?.(new DisplayMiss('pipe-closed'));
    lifetime.abort();
  };
  input?.on('error', disconnect);
  output?.on('error', disconnect);
  const stopped = wait.then(disconnect, disconnect);
  return {
    stopped,
    close() {
      disconnect();
      return stopped;
    },
    // The simulator status bar lock serializes captures. A failed transfer retires both pipes.
    async read(density: number, signal?: AbortSignal): Promise<DisplayFrame | undefined> {
      if (child.pid === undefined) throw new DisplayMiss('spawn-failed');
      if (!input || !output || pending || lifetime.signal.aborted)
        throw new DisplayMiss('pipe-closed');
      const request = Buffer.alloc(12);
      MAGIC.copy(request);
      request.writeUInt32BE(++sequence, 4);
      request.writeUInt32BE(density, 8);
      const { promise, resolve, reject } = Promise.withResolvers<DisplayFrame | undefined>();
      let header: ReturnType<typeof readFrameHeader>;
      const drain = () => {
        try {
          if (!header) {
            const bytes: Buffer | null = output.read(32);
            if (!bytes) return;
            header = readFrameHeader(bytes, sequence);
            if (!header) return resolve(undefined);
          }
          const png: Buffer | null = output.read(header.size);
          if (png) resolve(acceptFrame(header, png));
        } catch (error) {
          reject(error);
        }
      };
      const abort = () => reject(createRequestCanceledError({ phase: 'simulator-display' }));
      const timer = setTimeout(
        () => reject(new DisplayMiss('read-timeout')),
        sequence === 1 ? 2_000 : 1_000,
      );
      try {
        pending = reject;
        signal?.addEventListener('abort', abort, { once: true });
        output.on('readable', drain);
        if (signal?.aborted) abort();
        else
          input.write(request, (error) => {
            if (error) reject(new DisplayMiss('pipe-closed'));
          });
        return await promise;
      } catch (error) {
        pending = undefined;
        disconnect();
        throw error;
      } finally {
        clearTimeout(timer);
        output.off('readable', drain);
        signal?.removeEventListener('abort', abort);
        pending = undefined;
      }
    },
  };
}
