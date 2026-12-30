import { Buffer } from 'node:buffer';
import { snapshotSourceError } from './errors.ts';
import type { SnapshotSourceLimits } from './types.ts';

export const SNAPSHOT_SOURCE_PROTOCOL_VERSION = 1;
export const SNAPSHOT_SOURCE_VERSION = 'agent-device-simulator-ax-v1.11.0';
const FRAME_HEADER_BYTES = 4;

export const SNAPSHOT_SOURCE_WIRE_KEYS = Object.freeze([
  'verb',
  'requestId',
  'pid',
  'generation',
  'snapshotTree',
  'automationMode',
  'maxDepth',
  'maxNodes',
  'maxDurationMs',
  'maxResponseBytes',
  'customActions',
  'nativeLevelsHint',
  'surfaceHostExecutables',
  'simulatorUdid',
  'expectedProcessStartTime',
  'requireFullScreenWindow',
] as const);

export const SNAPSHOT_SOURCE_RESPONSE_KEYS = Object.freeze([
  'protocolVersion',
  'sourceVersion',
  'requestId',
  'generation',
  'ok',
  'pid',
  'tree',
  'truncated',
  'automationEnabled',
  'recovery',
  'error_kind',
  'error_code',
  'error',
  'surfaceHostExecutable',
  'processStartTime',
  'windowGeometry',
] as const);

export const SNAPSHOT_SOURCE_ATTRIBUTE_KEYS = Object.freeze([
  'XC_kAXXCAttributeElementType',
  'XC_kAXXCAttributeElementBaseType',
  'XC_kAXXCAttributeLabel',
  'XC_kAXXCAttributeValue',
  'XC_kAXXCAttributePlaceholderValue',
  'XC_kAXXCAttributeIdentifier',
  'XC_kAXXCAttributeFrame',
  'XC_kAXXCAttributeAutomationType',
  'XC_kAXXCAttributeTraits',
  'XC_kAXXCAttributeIsUserInteractionEnabled',
  'XC_kAXXCAttributeVisiblePoint',
  'XC_kAXXCAttributeCustomActions',
  'XC_kAXXCAttributeChildren',
] as const);

export type SnapshotBridgeEnvelope = Readonly<Record<string, unknown>>;

/**
 * Asks the guest to refuse the capture while a process of one of these system surface host
 * executables runs for the Simulator (`system-surface-host-present`), and to refuse it as well
 * when it cannot read the process table or place a candidate (`system-surface-host-unverified`).
 * The guest reads the process table in place, so the check spawns no host process (#2751).
 */
export type SnapshotBridgeSurfaceHostCheck = Readonly<{
  simulatorUdid: string;
  executables: readonly string[];
}>;

/**
 * The guest's native request accounting for one acquisition: how many native requests it
 * issued, how many the accessibility server rejected at their depth, how many re-rooted withheld
 * children, and the native levels of the last accepted request.
 */
export type SnapshotBridgeRecovery = Readonly<{
  requests: number;
  rejected: number;
  continuations: number;
  acceptedLevels: number;
}>;

const RECOVERY_FIELDS = ['requests', 'rejected', 'continuations', 'acceptedLevels'] as const;

export function readSnapshotBridgeRecovery(
  envelope: SnapshotBridgeEnvelope,
): SnapshotBridgeRecovery {
  const recovery = envelope.recovery;
  if (!isRecord(recovery)) throw snapshotSourceError('malformed-tree', 'recovery-invalid');
  const fields = RECOVERY_FIELDS.map((field) => [field, recovery[field]] as const);
  if (fields.some(([, value]) => !Number.isSafeInteger(value) || (value as number) < 0)) {
    throw snapshotSourceError('malformed-tree', 'recovery-invalid');
  }
  return Object.freeze(
    Object.fromEntries(fields) as Record<(typeof RECOVERY_FIELDS)[number], number>,
  );
}

export function encodeSnapshotBridgeFrame(
  value: unknown,
  limits: Pick<SnapshotSourceLimits, 'maxRequestBytes'>,
): Buffer {
  let body: Buffer;
  try {
    body = Buffer.from(JSON.stringify(value), 'utf8');
  } catch (error) {
    throw snapshotSourceError('malformed-tree', 'request-not-json', {}, error);
  }
  const frameBytes = body.length + FRAME_HEADER_BYTES;
  if (frameBytes > limits.maxRequestBytes) {
    throw snapshotSourceError('transport-failure', 'request-limit-exceeded', {
      frameBytes,
      maxRequestBytes: limits.maxRequestBytes,
    });
  }
  const header = Buffer.alloc(FRAME_HEADER_BYTES);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

export class SnapshotBridgeFrameDecoder {
  private readonly header = Buffer.alloc(FRAME_HEADER_BYTES);
  private headerBytes = 0;
  private readonly chunks: Buffer[] = [];
  private payloadBytes = 0;
  private expectedBodyBytes: number | undefined;
  private frame: Buffer | undefined;
  private readonly maxFrameBytes: number;

  constructor(maxFrameBytes: number) {
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) {
      throw snapshotSourceError('malformed-tree', 'frame-limit-invalid', { maxFrameBytes });
    }
    this.maxFrameBytes = maxFrameBytes;
  }

  push(chunk: Buffer): Buffer | undefined {
    if (this.frame) return this.acceptTrailingChunk(chunk);
    const header = this.readHeader(chunk);
    if (!header) return undefined;
    this.appendPayload(chunk, header.offset, header.bodyBytes);
    if (this.payloadBytes !== header.bodyBytes) return undefined;
    this.frame = Buffer.concat(this.chunks, header.bodyBytes);
    return this.frame;
  }

  private acceptTrailingChunk(chunk: Buffer): Buffer {
    if (chunk.length > 0) {
      throw snapshotSourceError('malformed-tree', 'multiple-frames', {
        trailingBytes: chunk.length,
      });
    }
    return this.frame!;
  }

  private readHeader(chunk: Buffer): { offset: number; bodyBytes: number } | undefined {
    if (this.headerBytes === FRAME_HEADER_BYTES) {
      return { offset: 0, bodyBytes: this.expectedBodyBytes! };
    }
    const headerBytes = Math.min(FRAME_HEADER_BYTES - this.headerBytes, chunk.length);
    chunk.copy(this.header, this.headerBytes, 0, headerBytes);
    this.headerBytes += headerBytes;
    if (this.headerBytes < FRAME_HEADER_BYTES) return undefined;
    const bodyBytes = this.header.readUInt32BE(0);
    if (bodyBytes === 0 || bodyBytes > this.maxFrameBytes) {
      throw snapshotSourceError('malformed-tree', 'frame-limit-exceeded', {
        bodyBytes,
        maxFrameBytes: this.maxFrameBytes,
      });
    }
    this.expectedBodyBytes = bodyBytes;
    return { offset: headerBytes, bodyBytes };
  }

  private appendPayload(chunk: Buffer, offset: number, bodyBytes: number): void {
    const remainingBytes = bodyBytes - this.payloadBytes;
    const chunkBytes = chunk.length - offset;
    if (chunkBytes > remainingBytes) {
      throw snapshotSourceError('malformed-tree', 'multiple-frames', {
        trailingBytes: chunkBytes - remainingBytes,
      });
    }
    if (chunkBytes === 0) return;
    this.chunks.push(chunk.subarray(offset));
    this.payloadBytes += chunkBytes;
  }

  finish(): Buffer {
    if (this.frame) return this.frame;
    throw snapshotSourceError('transport-failure', 'bridge-frame-incomplete', {
      headerBytes: this.headerBytes,
      payloadBytes: this.payloadBytes,
      expectedBodyBytes: this.expectedBodyBytes,
    });
  }
}

export function parseSnapshotBridgeEnvelope(body: Buffer): SnapshotBridgeEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch (error) {
    throw snapshotSourceError('malformed-tree', 'response-not-json', {}, error);
  }
  if (!isRecord(parsed)) {
    throw snapshotSourceError('malformed-tree', 'response-not-object');
  }
  return parsed;
}

export function createSnapshotBridgeDescribeRequest(
  input: Readonly<{
    requestId: string;
    pid: number;
    generation: string;
    maxDepth: number;
    maxNodes: number;
    maxDurationMs: number;
    maxResponseBytes: number;
    customActions?: true;
    nativeLevelsHint?: number;
    surfaceHosts?: SnapshotBridgeSurfaceHostCheck;
    /** The guest refuses the read when the pid no longer names the process with this start time. */
    expectedProcessStartTime?: string;
    /** The guest refuses unless the target's window measures full screen before and after the read. */
    requireFullScreenWindow?: true;
  }>,
): Readonly<Record<string, unknown>> {
  return Object.freeze({
    verb: 'describe',
    requestId: input.requestId,
    pid: input.pid,
    generation: input.generation,
    snapshotTree: true,
    automationMode: true,
    maxDepth: input.maxDepth,
    maxNodes: input.maxNodes,
    maxDurationMs: input.maxDurationMs,
    maxResponseBytes: input.maxResponseBytes,
    ...(input.customActions ? { customActions: true as const } : {}),
    ...(input.nativeLevelsHint !== undefined ? { nativeLevelsHint: input.nativeLevelsHint } : {}),
    ...(input.surfaceHosts
      ? {
          surfaceHostExecutables: input.surfaceHosts.executables,
          simulatorUdid: input.surfaceHosts.simulatorUdid,
        }
      : {}),
    ...(input.expectedProcessStartTime !== undefined
      ? { expectedProcessStartTime: input.expectedProcessStartTime }
      : {}),
    ...(input.requireFullScreenWindow ? { requireFullScreenWindow: true } : {}),
  });
}

export function createSnapshotBridgeForegroundOwnerRequest(
  requestId: string,
): Readonly<Record<string, unknown>> {
  return Object.freeze({ verb: 'foregroundOwner', requestId });
}

/** Whether the owner's window fills the screen; `unknown` is a runtime that measured nothing. */
export type SnapshotBridgeWindowGeometry = 'fullScreen' | 'windowed' | 'unknown';

/** The primary foreground accessibility owner the bridge named, without any tree. */
export type SnapshotBridgeForegroundOwner = Readonly<{
  pid: number;
  windowGeometry: SnapshotBridgeWindowGeometry;
}>;

const WINDOW_GEOMETRIES: ReadonlySet<unknown> = new Set(['fullScreen', 'windowed', 'unknown']);

/** Accepts a `foregroundOwner` reply; a refusal becomes its typed failure. */
export function acceptSnapshotBridgeForegroundOwner(
  envelope: SnapshotBridgeEnvelope,
  requestId: string,
): SnapshotBridgeForegroundOwner {
  assertSnapshotBridgeEnvelope(envelope, requestId);
  if (envelope.ok !== true) bridgeFailureFromEnvelope(envelope);
  const { pid, windowGeometry } = envelope;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    throw snapshotSourceError('malformed-tree', 'foreground-owner-pid-invalid');
  }
  if (!WINDOW_GEOMETRIES.has(windowGeometry)) {
    throw snapshotSourceError('malformed-tree', 'foreground-owner-geometry-invalid');
  }
  return { pid, windowGeometry: windowGeometry as SnapshotBridgeWindowGeometry };
}

export function assertSnapshotBridgeEnvelope(
  envelope: SnapshotBridgeEnvelope,
  requestId: string,
): void {
  if (envelope.protocolVersion !== SNAPSHOT_SOURCE_PROTOCOL_VERSION) {
    throw snapshotSourceError('transport-failure', 'protocol-version-mismatch', {
      expected: SNAPSHOT_SOURCE_PROTOCOL_VERSION,
      observed: envelope.protocolVersion,
    });
  }
  if (envelope.sourceVersion !== SNAPSHOT_SOURCE_VERSION) {
    throw snapshotSourceError('transport-failure', 'source-version-mismatch', {
      expected: SNAPSHOT_SOURCE_VERSION,
      observed: envelope.sourceVersion,
    });
  }
  if (envelope.requestId !== requestId) {
    throw snapshotSourceError('transport-failure', 'request-id-mismatch', {
      expected: requestId,
      observed: envelope.requestId,
    });
  }
}

function assertSnapshotBridgeTargetIdentity(
  envelope: SnapshotBridgeEnvelope,
  expected: Readonly<{ pid: number; generation: string }>,
): void {
  if (typeof envelope.pid !== 'number' || envelope.pid !== expected.pid) {
    throw snapshotSourceError('stale-target', 'bridge-pid-mismatch', {
      expectedPid: expected.pid,
      observedPid: envelope.pid,
    });
  }
  if (envelope.generation !== expected.generation) {
    throw snapshotSourceError('stale-target', 'bridge-generation-mismatch', {
      expectedGeneration: expected.generation,
      observedGeneration: envelope.generation,
    });
  }
}

/**
 * The one acceptance rule for a bridge reply, whichever process read the tree: the envelope must
 * answer this request about this target, and a refusal becomes its typed failure.
 */
export function acceptSnapshotBridgeEnvelope(
  envelope: SnapshotBridgeEnvelope,
  expected: Readonly<{ requestId: string; pid: number; generation: string }>,
  scrubText?: (text: string) => string,
): SnapshotBridgeEnvelope {
  try {
    assertSnapshotBridgeEnvelope(envelope, expected.requestId);
    // A request refusal can name no target, so classify it before reading identity.
    if (envelope.ok !== true) bridgeFailureFromEnvelope(envelope, scrubText);
    assertSnapshotBridgeTargetIdentity(envelope, expected);
    if (typeof envelope.truncated !== 'boolean') {
      throw snapshotSourceError('malformed-tree', 'truncated-invalid');
    }
    return envelope;
  } catch (error) {
    // The source timer emits the message before the router reads the typed failure.
    if (scrubText && error instanceof Error) error.message = scrubText(error.message);
    throw error;
  }
}

export function bridgeFailureFromEnvelope(
  envelope: SnapshotBridgeEnvelope,
  scrubText?: (text: string) => string,
): never {
  const kind = envelope.error_kind;
  const code = typeof envelope.error_code === 'string' ? envelope.error_code : 'guest-error';
  const message = typeof envelope.error === 'string' ? envelope.error : undefined;
  const surfaceHostExecutable =
    typeof envelope.surfaceHostExecutable === 'string' ? envelope.surfaceHostExecutable : undefined;
  const details = {
    ...(message ? { guestMessage: (scrubText?.(message) ?? message).slice(0, 1024) } : {}),
    ...(surfaceHostExecutable ? { surfaceHostExecutable } : {}),
  };
  if (kind === 'unsupported') throw snapshotSourceError('unsupported', code, details);
  if (kind === 'malformed_tree') throw snapshotSourceError('malformed-tree', code, details);
  if (kind === 'application_not_responding') {
    throw snapshotSourceError('timeout', code, details);
  }
  if (kind === 'application_unavailable') {
    throw snapshotSourceError('transport-failure', code, details);
  }
  if (kind === 'bad_request') throw snapshotSourceError('malformed-tree', code, details);
  // Each reader reads the target's start time around the tree, so either can see a new process.
  if (kind === 'stale_target') throw snapshotSourceError('stale-target', code, details);
  if (kind === 'response_limit_exceeded') {
    throw snapshotSourceError('transport-failure', code, details);
  }
  throw snapshotSourceError('transport-failure', code, details);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
