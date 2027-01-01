import { createRequestCanceledError, AppError } from '@agent-device/kernel/errors';
import { createHash } from 'node:crypto';
import {
  literalFromMaestroRegex,
  maestroObservationMatches,
  MAESTRO_RUNTIME_ADAPTER_POLICY,
  resolveMaestroTargetFromSnapshot,
  hasMaestroRecursiveRelations,
  type MaestroDispatchSelector,
  type MaestroObservation,
  type MaestroObservationCondition,
  type MaestroPlatform,
  type MaestroRuntimeMetrics,
  type MaestroRuntimeReadContext,
  type MaestroSelector,
  type MaestroSnapshotTargetQuery,
  type MaestroTargetMatch,
  type MaestroTargetQuery,
} from '@agent-device/maestro';
import { attachRefs } from '@agent-device/kernel/snapshot';
import {
  getSnapshotReferenceFrame,
  type TouchReferenceFrame,
} from '@agent-device/capture-kit/touch-reference-frame';
import { isPositiveFiniteRect, rectContains } from '@agent-device/kernel/rect';
import { pointInsideRect } from '@agent-device/kernel/rect-center';
import type { Rect } from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import { buildIosInteractiveSnapshotPresentation } from '@agent-device/capture-kit/ios-snapshot-engine';
import { assertTapTargetClearOfVisibleKeyboard } from '@agent-device/selectors/keyboard-occlusion';

export const MAESTRO_OBSERVATION_POLL_MS = MAESTRO_RUNTIME_ADAPTER_POLICY.observationPollMs;
/** A failed read or dispatch may recover for this long, also when no wait is left. */
export const MAESTRO_READ_RECOVERY_MS = MAESTRO_RUNTIME_ADAPTER_POLICY.readRecoveryMs;
export type DaemonMaestroRuntimeDependencies = {
  readonly now: () => number;
  readonly sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
};

export type MaestroSnapshotReader = (context: MaestroRuntimeReadContext) => Promise<SnapshotState>;

export type MaestroSnapshotSource = {
  readonly capture: MaestroSnapshotReader;
  readonly bindObservation: (observation: MaestroObservation) => MaestroObservation;
  readonly reuseObservation: (context: MaestroRuntimeReadContext) => SnapshotState | undefined;
  readonly readMetrics: () => Pick<MaestroRuntimeMetrics, 'hierarchyCaptures'>;
  readonly invalidate: (generation: number) => void;
  readonly requireStability: (generation: number) => void;
  readonly consumeStabilityFromVisualWait: (context: MaestroRuntimeReadContext) => void;
  readonly prime: (generation: number, snapshot: SnapshotState) => void;
  readonly settlePending: (
    context: MaestroRuntimeReadContext,
  ) => Promise<StableMaestroSnapshot | undefined>;
};

export type StableMaestroSnapshot = {
  readonly snapshot: SnapshotState;
  readonly signature: string;
  readonly settled: boolean;
};

type MaestroTargetResolutionMode = 'tap' | 'swipe' | 'observe';

export async function captureRetriableMaestroSnapshot(
  params: {
    readonly context: MaestroRuntimeReadContext;
    readonly snapshot: MaestroSnapshotReader;
    readonly dependencies: DaemonMaestroRuntimeDependencies;
  },
  deadline: number,
): Promise<SnapshotState> {
  while (true) {
    throwIfAborted(params.context.signal);
    try {
      return await params.snapshot(params.context);
    } catch (error) {
      if (!isRetriableSnapshotError(error)) throw error;
      throwIfAborted(params.context.signal);
      const slept = await sleepWithinDeadline(
        params.dependencies,
        deadline,
        MAESTRO_OBSERVATION_POLL_MS,
        params.context.signal,
      );
      if (!slept) throw error;
    }
  }
}

export function resolveTypedMaestroTarget(params: {
  readonly query: MaestroTargetQuery;
  readonly context: MaestroRuntimeReadContext;
  readonly snapshot: SnapshotState;
  readonly platform: Extract<MaestroPlatform, 'ios' | 'android'>;
  readonly reusedObservation?: boolean;
}): MaestroTargetMatch {
  return resolveTargetFromSnapshot({
    ...params,
    mode: params.query.purpose === 'swipe' ? 'swipe' : 'tap',
  });
}

function resolveTargetFromSnapshot(params: {
  readonly query: MaestroSnapshotTargetQuery & {
    readonly includeSurfaceSignature?: boolean;
    readonly purpose?: MaestroTargetQuery['purpose'];
  };
  readonly context: MaestroRuntimeReadContext;
  readonly snapshot: SnapshotState;
  readonly platform: Extract<MaestroPlatform, 'ios' | 'android'>;
  readonly mode: MaestroTargetResolutionMode;
  readonly reusedObservation?: boolean;
}): MaestroTargetMatch {
  const frame = getSnapshotReferenceFrame(params.snapshot);
  const presentation =
    params.platform === 'ios'
      ? buildIosInteractiveSnapshotPresentation(params.snapshot.nodes)
      : undefined;
  const interactiveSnapshot = presentation
    ? { ...params.snapshot, nodes: attachRefs(presentation.nodes, 'dense', 'apple') }
    : params.snapshot;
  const resolution = resolveMaestroTargetFromSnapshot(
    params.snapshot,
    params.query,
    params.platform,
    {
      interactiveBounds: params.mode === 'tap',
      presentation: presentation
        ? {
            snapshot: interactiveSnapshot,
            presentedIndexesBySourceIndex: presentation.presentedIndexesBySourceIndex,
          }
        : undefined,
    },
  );
  const match = targetMatchFromResolution(
    resolution,
    params.snapshot,
    params.context.generation,
    frame,
    params.query,
    params.platform,
    params.mode,
  );
  // A reused observation authorizes only the atomic route. Point dispatch must use a fresh capture.
  if (
    resolution.ok &&
    params.platform === 'ios' &&
    params.query.purpose === 'tap' &&
    (!params.reusedObservation || match.dispatchSelector)
  ) {
    assertTapTargetClearOfVisibleKeyboard({
      nodes: params.snapshot.nodes,
      node: { ...resolution.node, rect: resolution.rect },
      action: 'click',
      label: 'Maestro tapOn target',
      tapPoint: pointInsideRect(resolution.rect),
      ...(params.snapshot.keyboard ? { keyboard: params.snapshot.keyboard } : {}),
    });
  }
  return match;
}

export async function observeTypedMaestroCondition(params: {
  readonly condition: MaestroObservationCondition;
  readonly timeoutMs: number;
  readonly context: MaestroRuntimeReadContext;
  readonly snapshot: MaestroSnapshotReader;
  readonly dependencies: DaemonMaestroRuntimeDependencies;
  readonly platform: Extract<MaestroPlatform, 'ios' | 'android'>;
}): Promise<MaestroTargetMatch> {
  validateTimeout(params.timeoutMs, 'observation');
  let lastMatch: MaestroTargetMatch | undefined;
  const startedAt = params.dependencies.now();
  const conditionDeadline = startedAt + params.timeoutMs;
  const recoveryDeadline = startedAt + Math.max(params.timeoutMs, MAESTRO_READ_RECOVERY_MS);

  while (true) {
    throwIfAborted(params.context.signal);
    const snapshot = await captureRetriableMaestroSnapshot(params, recoveryDeadline);
    const match = resolveTargetFromSnapshot({
      query: { selector: params.condition.selector },
      context: params.context,
      snapshot,
      platform: params.platform,
      mode: 'observe',
    });
    lastMatch = match;
    if (maestroObservationMatches(params.condition, match)) return match;
    if (params.dependencies.now() >= conditionDeadline) break;

    await sleepWithinDeadline(
      params.dependencies,
      conditionDeadline,
      MAESTRO_OBSERVATION_POLL_MS,
      params.context.signal,
    );
  }

  throwIfAborted(params.context.signal);
  return requireObservationResult(lastMatch);
}

export async function scrollUntilTypedMaestroTarget(params: {
  readonly selector: MaestroSelector;
  readonly direction: string;
  readonly timeoutMs: number;
  readonly context: MaestroRuntimeReadContext;
  readonly snapshot: MaestroSnapshotReader;
  readonly scroll: (remainingMs: number, snapshot: SnapshotState) => Promise<SnapshotState>;
  readonly dependencies: DaemonMaestroRuntimeDependencies;
  readonly platform: Extract<MaestroPlatform, 'ios' | 'android'>;
}): Promise<MaestroTargetMatch> {
  validateTimeout(params.timeoutMs, 'scrollUntilVisible');
  const deadline = params.dependencies.now() + params.timeoutMs;
  let lastMatch: MaestroTargetMatch | undefined;
  let settledSnapshot: SnapshotState | undefined;

  while (true) {
    throwIfAborted(params.context.signal);
    const snapshot = settledSnapshot ?? (await captureRetriableMaestroSnapshot(params, deadline));
    settledSnapshot = undefined;
    lastMatch = resolveTargetFromSnapshot({
      query: { selector: params.selector },
      context: params.context,
      snapshot,
      platform: params.platform,
      mode: 'observe',
    });
    if (
      lastMatch.visiblePercentage === MAESTRO_RUNTIME_ADAPTER_POLICY.scrollUntilVisiblePercentage
    ) {
      return lastMatch;
    }
    if (params.dependencies.now() >= deadline) break;

    const remaining = deadline - params.dependencies.now();
    if (remaining > 0) {
      settledSnapshot = await params.scroll(remaining, snapshot);
    }
  }

  throwIfAborted(params.context.signal);
  return requireObservationResult(lastMatch);
}

export async function waitForTypedSnapshotStability(params: {
  readonly timeoutMs: number;
  readonly context: MaestroRuntimeReadContext;
  readonly snapshot: MaestroSnapshotReader;
  readonly dependencies: DaemonMaestroRuntimeDependencies;
  readonly initialSnapshot?: SnapshotState;
}): Promise<StableMaestroSnapshot> {
  validateTimeout(params.timeoutMs, 'waitForAnimationToEnd');
  const deadline = params.dependencies.now() + params.timeoutMs;
  let previous =
    params.initialSnapshot ?? (await captureRetriableMaestroSnapshot(params, deadline));
  let previousSignature = maestroSnapshotSignature(previous);

  while (true) {
    throwIfAborted(params.context.signal);
    await sleepWithinDeadline(
      params.dependencies,
      deadline,
      MAESTRO_OBSERVATION_POLL_MS,
      params.context.signal,
    );
    const snapshot = await captureRetriableMaestroSnapshot(params, deadline);
    const signature = maestroSnapshotSignature(snapshot);
    if (signature === previousSignature) return { snapshot, signature, settled: true };
    previous = snapshot;
    previousSignature = signature;

    if (params.dependencies.now() >= deadline) {
      return { snapshot: previous, signature: previousSignature, settled: false };
    }
  }
}

function snapshotViewportRect(frame: TouchReferenceFrame | undefined): Rect | undefined {
  return frame
    ? { x: 0, y: 0, width: frame.referenceWidth, height: frame.referenceHeight }
    : undefined;
}

function targetMatchFromResolution(
  resolution: ReturnType<typeof resolveMaestroTargetFromSnapshot>,
  snapshot: SnapshotState,
  generation: number,
  frame: TouchReferenceFrame | undefined,
  query: MaestroSnapshotTargetQuery & { includeSurfaceSignature?: boolean },
  platform: Extract<MaestroPlatform, 'ios' | 'android'>,
  mode: MaestroTargetResolutionMode,
): MaestroTargetMatch {
  if (!resolution.ok) {
    const viewport = snapshotViewportRect(frame);
    return {
      generation,
      matched: resolution.evidence.matched,
      visible: resolution.evidence.visible,
      candidateCount: resolution.evidence.candidateCount,
      failureReason: resolution.failureReason,
      ...(resolution.evidence.ref ? { ref: resolution.evidence.ref } : {}),
      ...(viewport ? { viewport } : {}),
    };
  }
  const dispatchSelector = resolveAtomicIosDispatchSelector({
    query,
    platform,
    mode,
    dispatchCandidates: resolution.dispatchCandidates,
  });
  const viewport = snapshotViewportRect(frame);
  return {
    generation,
    matched: true,
    visible: true,
    ...(viewport ? { visiblePercentage: visibleScreenPercentage(resolution.rect, viewport) } : {}),
    candidateCount: resolution.evidence.candidateCount,
    rect: resolution.rect,
    ...(resolution.evidence.ref ? { ref: resolution.evidence.ref } : {}),
    ...(viewport ? { viewport } : {}),
    ...(dispatchSelector ? { dispatchSelector } : {}),
    ...(query.includeSurfaceSignature
      ? { surfaceSignature: maestroSnapshotSignature(snapshot) }
      : {}),
  };
}

function visibleScreenPercentage(rect: Rect, viewport: Rect): number {
  if (!isPositiveFiniteRect(rect) || !isPositiveFiniteRect(viewport)) return 0;
  if (rectContains(viewport, rect)) return 100;

  const width = Math.max(
    0,
    Math.min(rect.x + rect.width, viewport.x + viewport.width) - Math.max(rect.x, viewport.x),
  );
  const height = Math.max(
    0,
    Math.min(rect.y + rect.height, viewport.y + viewport.height) - Math.max(rect.y, viewport.y),
  );
  return (width * height * 100) / (rect.width * rect.height);
}

function resolveAtomicIosDispatchSelector(params: {
  query: MaestroSnapshotTargetQuery;
  platform: Extract<MaestroPlatform, 'ios' | 'android'>;
  mode: MaestroTargetResolutionMode;
  dispatchCandidates: number;
}): MaestroDispatchSelector | undefined {
  const { query, platform, mode, dispatchCandidates } = params;
  if (!allowsAtomicIosDispatch(query, platform, mode) || dispatchCandidates !== 1) return undefined;
  return singleExactDispatchSelector(query.selector);
}

function allowsAtomicIosDispatch(
  query: MaestroSnapshotTargetQuery,
  platform: Extract<MaestroPlatform, 'ios' | 'android'>,
  mode: MaestroTargetResolutionMode,
): boolean {
  return (
    platform === 'ios' &&
    mode === 'tap' &&
    query.allowAtomicSelectorDispatch === true &&
    !hasMaestroRecursiveRelations(query.selector)
  );
}

function singleExactDispatchSelector(
  selector: MaestroSelector,
): MaestroDispatchSelector | undefined {
  const entries = Object.entries(selector).filter(([, value]) => value !== undefined);
  if (entries.length !== 1) return undefined;
  const [key, rawValue] = entries[0]!;
  if (!isDispatchSelectorKey(key) || typeof rawValue !== 'string') return undefined;
  const value = literalFromMaestroRegex(rawValue)?.trim();
  return value ? { key, value } : undefined;
}

function isDispatchSelectorKey(key: string): key is MaestroDispatchSelector['key'] {
  return key === 'id' || key === 'label' || key === 'text';
}

async function sleepWithinBudget(
  dependencies: DaemonMaestroRuntimeDependencies,
  milliseconds: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    await dependencies.sleep(milliseconds, signal);
  } catch (error) {
    if (signal?.aborted) throw createRequestCanceledError();
    throw error;
  }
  throwIfAborted(signal);
}

export async function sleepWithinDeadline(
  dependencies: DaemonMaestroRuntimeDependencies,
  deadline: number,
  intervalMs: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const remaining = deadline - dependencies.now();
  if (remaining <= 0) return false;
  await sleepWithinBudget(dependencies, Math.min(intervalMs, remaining), signal);
  return true;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw createRequestCanceledError();
}

function validateTimeout(timeoutMs: number, command: string): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new AppError('INVALID_ARGS', `${command} timeout must be a non-negative number.`);
  }
}

function isRetriableSnapshotError(error: unknown): boolean {
  return error instanceof AppError && error.details?.retriable === true;
}

export function maestroSnapshotSignature(snapshot: SnapshotState): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        [...snapshot.nodes]
          .sort((left, right) => left.index - right.index)
          .map((node) => ({
            index: node.index,
            parentIndex: node.parentIndex,
            identifier: node.identifier ?? '',
            label: node.label ?? '',
            value: node.value ?? '',
            enabled: node.enabled ?? false,
            selected: node.selected ?? false,
            focused: node.focused ?? false,
            checked: node.checked ?? false,
            bounds: maestroSnapshotBounds(node.rect),
          })),
      ),
    )
    .digest('hex');
}

function maestroSnapshotBounds(
  rect: Rect | undefined,
): { left: number; top: number; right: number; bottom: number } | undefined {
  if (!rect) return undefined;
  return {
    left: Math.trunc(rect.x),
    top: Math.trunc(rect.y),
    right: Math.trunc(rect.x + rect.width),
    bottom: Math.trunc(rect.y + rect.height),
  };
}

function requireObservationResult(match: MaestroTargetMatch | undefined): MaestroTargetMatch {
  if (match) return match;
  throw new AppError('COMMAND_FAILED', 'Maestro observation completed without a snapshot result.');
}
