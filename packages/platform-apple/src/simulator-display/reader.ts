import type { DeviceRotation } from '@agent-device/contracts/device';
import { hasPngSignature } from '@agent-device/capture-kit/png';
import { computeDensityScaledScreenshotSize } from '@agent-device/capture-kit/screenshot-density';
import { runCmdBackground } from '@agent-device/host-kit/command';
import { createRequestCanceledError } from '@agent-device/kernel/errors';

import { panelContentRotation } from '../core/display-inventory.ts';

const MAGIC = Buffer.from('ADP1');
const END = Buffer.from('0000000049454e44ae426082', 'hex');
export class DisplayMiss extends Error {
  readonly reason:
    | 'invalid-frame'
    | 'stale-display'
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

function wholePixelGrid(
  width: number,
  height: number,
  scale: number,
  step: number,
  density: number,
) {
  return (
    width > 0 &&
    width < height &&
    height <= 8192 &&
    width * height <= 16 * 1024 * 1024 &&
    (scale === 2 || scale === 3) &&
    (step === 1 || step === scale) &&
    density * step === scale &&
    width % step === 0 &&
    height % step === 0
  );
}

function readFrameHeader(header: Buffer, sequence: number, density: number) {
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
  const width = header.readUInt32BE(12);
  const height = header.readUInt32BE(16);
  const scale = header.readUInt32BE(20);
  const turn = header.readUInt32BE(24);
  const step = header.readUInt32BE(28);
  const displayRotation = panelContentRotation(`rot${turn * 90}`);
  if (
    size < 57 ||
    size > 32 * 1024 * 1024 ||
    !displayRotation ||
    !wholePixelGrid(width, height, scale, step, density)
  ) {
    throw new DisplayMiss('invalid-frame');
  }
  const upright = turn % 2 ? { width: height, height: width } : { width, height };
  const expected = computeDensityScaledScreenshotSize(upright, scale, density) ?? upright;
  return { size, displayRotation, ...expected };
}

function acceptFrame(
  header: NonNullable<ReturnType<typeof readFrameHeader>>,
  png: Buffer,
): DisplayFrame {
  if (
    png.length !== header.size ||
    !hasPngSignature(png) ||
    png.readUInt32BE(8) !== 13 ||
    png.toString('latin1', 12, 16) !== 'IHDR' ||
    png.readUInt32BE(16) !== header.width ||
    png.readUInt32BE(20) !== header.height ||
    !png.subarray(-END.length).equals(END)
  )
    throw new DisplayMiss('invalid-frame');
  return { png, displayRotation: header.displayRotation };
}

export type DisplayReader = ReturnType<typeof startDisplayReader>;

export function startDisplayReader(binary: string, developerDir: string, udid: string) {
  const lifetime = new AbortController();
  const { child, wait } = runCmdBackground(binary, [developerDir, udid], {
    stdio: ['pipe', 'pipe', 'ignore'],
    captureOutput: false,
    allowFailure: true,
    signal: lifetime.signal,
    kill: { signal: 'SIGTERM', graceMs: 200 },
  });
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
            header = readFrameHeader(bytes, sequence, density);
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
