import { AppError } from '@agent-device/kernel/errors';
import { findNodeByRef, normalizeRef, type SnapshotNode } from '@agent-device/kernel/snapshot';
import type { DaemonWaitTarget } from '@agent-device/contracts/daemon-command-surface';
import type { AgentDeviceBackend } from '@agent-device/contracts/backend';
import type { SettleChangingNode } from '@agent-device/contracts/interaction';
import type { PublicPlatform } from '@agent-device/kernel/device';
import type { CapturedSnapshot } from './selector-read-shared.ts';
import { checkWaitText, STALE_REF_HINT } from '@agent-device/selectors';
import { INTERACTION_ERROR_REASONS } from '@agent-device/selectors/interaction-error';
import { resolveRefLabel } from './selector-read-utils.ts';
import { sleepWithWaitCancellation } from './wait-polling.ts';
import { waitForAbsent, waitForAbsentText } from './wait-absent.ts';
import { waitForSelector } from './wait-selector.ts';
import { waitForStable } from './wait-stable.ts';
import { waitForText } from './wait-text.ts';

export type WaitCommandContext = {
  session?: string;
  requestId?: string;
  signal?: AbortSignal;
  metadata?: Record<string, unknown>;
};

export type SelectorWaitSnapshotOptions = {
  depth?: number;
  scope?: string;
  raw?: boolean;
};

export type WaitCommandOptions = WaitCommandContext &
  SelectorWaitSnapshotOptions & {
    target: DaemonWaitTarget;
  };

export type WaitCommandResult =
  | { kind: 'sleep'; waitedMs: number }
  | { kind: 'text'; waitedMs: number; text: string }
  | {
      kind: 'selector';
      waitedMs: number;
      selector: string;
      /** ADR 0012 decision 3: the satisfying match and the tree it came from, for record-time evidence. */
      node?: SnapshotNode;
      preActionNodes?: SnapshotNode[];
    }
  | { kind: 'absent'; waitedMs: number }
  | {
      kind: 'stable';
      waitedMs: number;
      captures: number;
      nodeCount: number;
      hint?: string;
    };

export type SelectorWaitRuntime = {
  backend: {
    platform: PublicPlatform;
    readTestIds?: AgentDeviceBackend['readTestIds'];
    /**
     * The backend's native text reading, present only when the bound runtime advertised the
     * conditional `findText` operation. It is consulted first and is authoritative ONLY when it
     * answers `true`; see `waitForText`.
     */
    findText?: (context: WaitCommandContext, text: string) => Promise<{ found: boolean }>;
  };
  clock?: {
    now(): number;
    sleep(ms: number): Promise<void>;
  };
  signal?: AbortSignal;
};

type StableCaptureResult = {
  settled: boolean;
  stalled: boolean;
  waitedMs: number;
  captures: number;
  nodeCount: number;
  changingNodes?: SettleChangingNode[];
  failure?: { error: unknown };
};

export type SelectorWaitOperations<Runtime extends SelectorWaitRuntime> = {
  captureSnapshot: (
    runtime: Runtime,
    options: WaitCommandContext & SelectorWaitSnapshotOptions,
    captureOptions: {
      updateSession: boolean;
      scope?: string;
      includeRects?: boolean;
      interactiveOnly?: boolean;
      includeHiddenContentHints?: boolean;
    },
  ) => Promise<CapturedSnapshot>;
  requireSnapshot: (
    runtime: Runtime,
    requestedName: string | undefined,
  ) => Promise<{ snapshot: { nodes: SnapshotNode[] } }>;
  stable: {
    defaultQuietMs: number;
    tinyTreeHint: string;
    tinyTreeNodeCount: number;
    capture: (
      runtime: Runtime,
      options: WaitCommandContext & SelectorWaitSnapshotOptions,
      params: { quietMs: number; timeoutMs: number },
    ) => Promise<StableCaptureResult>;
  };
};

export function createSelectorWaitCommands<Runtime extends SelectorWaitRuntime>(
  operations: SelectorWaitOperations<Runtime>,
): {
  waitCommand: (runtime: Runtime, options: WaitCommandOptions) => Promise<WaitCommandResult>;
} {
  const waitCommand = async (
    runtime: Runtime,
    options: WaitCommandOptions,
  ): Promise<WaitCommandResult> => {
    switch (options.target.kind) {
      case 'sleep':
        await sleepWithWaitCancellation(runtime, options, options.target.durationMs);
        return { kind: 'sleep', waitedMs: options.target.durationMs };
      case 'ref':
        return await waitForRef(
          operations,
          runtime,
          options,
          options.target.ref,
          options.target.timeoutMs,
        );
      case 'selector':
        return await waitForSelector(
          operations,
          runtime,
          options,
          options.target.selector,
          options.target.timeoutMs,
          options.target.recordedLandmark,
        );
      case 'absent':
        return await waitForAbsent(
          operations,
          runtime,
          options,
          options.target.selector,
          options.target.timeoutMs,
        );
      case 'absent-text':
        return await waitForAbsentText(
          operations,
          runtime,
          options,
          options.target.text,
          options.target.timeoutMs,
        );
      case 'stable':
        return await waitForStable(
          operations,
          runtime,
          options,
          options.target.quietMs,
          options.target.timeoutMs,
        );
      case 'text':
        return await waitForTextTarget(
          operations,
          runtime,
          options,
          options.target.text,
          options.target.timeoutMs,
        );
      default:
        return assertNever(options.target);
    }
  };

  return { waitCommand };
}

async function waitForRef<Runtime extends SelectorWaitRuntime>(
  operations: SelectorWaitOperations<Runtime>,
  runtime: Runtime,
  options: WaitCommandOptions,
  rawRef: string,
  timeoutMs: number | null | undefined,
): Promise<Extract<WaitCommandResult, { kind: 'text' }>> {
  const capture = await operations.requireSnapshot(runtime, options.session);
  const ref = normalizeRef(rawRef);
  if (!ref) throw new AppError('INVALID_ARGS', `Invalid ref: ${rawRef}`);
  const node = findNodeByRef(capture.snapshot.nodes, ref);
  if (!node) {
    throw new AppError('COMMAND_FAILED', `Ref ${rawRef} not found`, {
      reason: INTERACTION_ERROR_REASONS.refNotFound.reason,
      ref,
      hint: STALE_REF_HINT,
    });
  }
  const text = resolveRefLabel(node, capture.snapshot.nodes);
  if (!text) {
    throw new AppError('COMMAND_FAILED', `Ref ${rawRef} has no label to wait for`, {
      reason: INTERACTION_ERROR_REASONS.refUnlabeled.reason,
      ref,
    });
  }
  return await waitForText(operations, runtime, options, text, timeoutMs);
}

async function waitForTextTarget<Runtime extends SelectorWaitRuntime>(
  operations: SelectorWaitOperations<Runtime>,
  runtime: Runtime,
  options: WaitCommandOptions,
  text: string,
  timeoutMs: number | null | undefined,
): Promise<Extract<WaitCommandResult, { kind: 'text' }>> {
  const waitText = checkWaitText(text);
  if (!waitText.ok) throw new AppError(waitText.code, waitText.message);
  return await waitForText(operations, runtime, options, waitText.text, timeoutMs);
}

function assertNever(value: never): never {
  throw new Error(`Unsupported wait target: ${String(value)}`);
}
