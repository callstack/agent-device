import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  AppError,
  INTERACTOR_BINDING_REFUSAL_REASONS,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type {
  Interactor,
  RunnerContext,
  SnapshotOptions,
  SnapshotRuntimeAcquiredResult,
  SnapshotRuntimeResult,
  SnapshotResult,
} from './interactor-types.ts';
import type { RuntimeOperationFact } from './platform-runtime.ts';

export type { SnapshotRuntimeAcquiredResult, SnapshotResult } from './interactor-types.ts';

/** Why a capture that requires foreground-owner proof refused. */
export const FOREGROUND_OWNER_PROOF_REASONS = {
  // The source could not prove that the requested app owned the screen for the whole read: another
  // surface was in front, the probe was inconclusive, or only an activating reader could serve it.
  unproven: { reason: 'foreground_owner_unproven' },
} as const satisfies ReasonTable<'snapshot'>;

/** The refusal a capture that requires foreground-owner proof raises instead of a fallback. */
export function foregroundOwnerUnprovenError(cause: string): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'The requested app was not proven to own the screen for the whole capture.',
    { reason: FOREGROUND_OWNER_PROOF_REASONS.unproven.reason, cause },
  );
}

/** Why this snapshot seam refuses before or after the interactor runs. */
const SNAPSHOT_RUNTIME_REFUSAL_REASONS = {
  // An acquired iOS snapshot reached a host with no presentation owner to publish it through.
  presenterMissing: { reason: 'ios-snapshot-presenter-missing' },
} as const satisfies ReasonTable<'snapshot'>;

/** Runner metadata needed by the selected snapshot implementation, without request-owned state. */
export type SnapshotRuntimeExecution = Readonly<Omit<RunnerContext, 'appBundleId' | 'signal'>>;

/** Neutral snapshot intent. The request binding supplies exact-owner authority. */
export type CaptureSnapshotInput = Readonly<{
  options?: Readonly<Omit<SnapshotOptions, 'signal'>>;
  execution?: SnapshotRuntimeExecution;
  /**
   * Per-capture cancellation, composed with the binding's own signal. A command that captures
   * once needs nothing here. A POLLING command does: `wait` enforces each poll's remaining
   * budget by aborting that capture and then waiting for it to quiesce (it deliberately does
   * not race-and-abandon, so a late capture cannot mutate session state or keep a helper).
   * Without this a stalled capture consumes the whole request instead of producing the poll's
   * stalled-capture verdict.
   */
  signal?: AbortSignal;
}>;

/**
 * The one place a per-capture signal joins its binding's: the binding always cancels, the
 * caller may cancel sooner — identically for app and desktop surface captures.
 */
export function captureSnapshotSignal(
  bindingSignal: AbortSignal,
  input: CaptureSnapshotInput,
): AbortSignal {
  return input.signal === undefined
    ? bindingSignal
    : AbortSignal.any([bindingSignal, input.signal]);
}

export type SnapshotRuntimeOperations = Readonly<{
  captureSnapshot(input: CaptureSnapshotInput): Promise<SnapshotResult>;
  captureSnapshotWithCustomActions(input: CaptureSnapshotInput): Promise<SnapshotResult>;
  captureSnapshotWithoutActiveApp(input: CaptureSnapshotInput): Promise<SnapshotResult>;
}>;

export type SnapshotRuntimeOperationFacts = Readonly<{
  captureSnapshot: RuntimeOperationFact;
  captureSnapshotWithCustomActions: RuntimeOperationFact;
  captureSnapshotWithoutActiveApp: RuntimeOperationFact;
}>;

/** Builds the exhaustive owner claims for the three composable snapshot requirements. */
export function snapshotRuntimeOperationFacts(
  input: Readonly<{
    capture: RuntimeOperationFact;
    customActions: RuntimeOperationFact;
    withoutActiveApp: RuntimeOperationFact;
  }>,
): SnapshotRuntimeOperationFacts {
  return Object.freeze({
    captureSnapshot: input.capture,
    captureSnapshotWithCustomActions: input.customActions,
    captureSnapshotWithoutActiveApp: input.withoutActiveApp,
  });
}

/** Existing desktop-surface mechanics injected without exposing daemon/session ownership. */
export type SnapshotRuntimeHost = Readonly<{
  captureSurface(
    device: DeviceInfo,
    options: CaptureSnapshotInput['options'],
    signal: AbortSignal,
  ): Promise<SnapshotResult>;
  presentIosAcquisition(
    input: SnapshotRuntimeAcquiredResult,
    options: CaptureSnapshotInput['options'],
  ): SnapshotResult | Promise<SnapshotResult>;
}>;

export type SnapshotRuntimePresenter = (
  input: SnapshotRuntimeAcquiredResult,
  options: CaptureSnapshotInput['options'],
) => SnapshotResult | Promise<SnapshotResult>;

export type LocalSnapshotInteractorResolver = (
  device: DeviceInfo,
  runner: RunnerContext,
) => Promise<Interactor>;

export type ProviderSnapshotInteractorResolver = (runner: RunnerContext) => Interactor | undefined;

type SnapshotInteractorBindingParams =
  | Readonly<{
      device: DeviceInfo;
      signal: AbortSignal;
      ownership: 'local';
      resolveInteractor: LocalSnapshotInteractorResolver;
      presentIosAcquisition?: never;
    }>
  | Readonly<{
      device: DeviceInfo;
      signal: AbortSignal;
      ownership: 'provider';
      resolveInteractor: ProviderSnapshotInteractorResolver;
      presentIosAcquisition?: SnapshotRuntimePresenter;
    }>;

/** Captures one selected owner's interactor authority for the lifetime of a request binding. */
function bindSnapshotInteractor(
  params: SnapshotInteractorBindingParams,
): SnapshotRuntimeOperations {
  const captureSnapshot = async (input: CaptureSnapshotInput) => {
    await assertSnapshotObservationOwner(params, input);
    const signal = captureSnapshotSignal(params.signal, input);
    const runner: RunnerContext = {
      ...input.execution,
      appBundleId: input.options?.appBundleId,
      signal,
    };
    const interactor =
      params.ownership === 'local'
        ? await params.resolveInteractor(params.device, runner)
        : params.resolveInteractor(runner);
    if (!interactor) {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'Provider-owned snapshot operation has no bound provider interactor.',
        {
          reason: INTERACTOR_BINDING_REFUSAL_REASONS.providerInteractorMissing.reason,
          deviceId: params.device.id,
        },
      );
    }
    const result: SnapshotRuntimeResult = await interactor.snapshot({ ...input.options, signal });
    if (!isSnapshotRuntimeAcquiredResult(result)) return result;
    if (!params.presentIosAcquisition) {
      throw new AppError(
        'COMMAND_FAILED',
        'Acquired iOS snapshot has no host presentation owner.',
        {
          reason: SNAPSHOT_RUNTIME_REFUSAL_REASONS.presenterMissing.reason,
          deviceId: params.device.id,
        },
      );
    }
    return await params.presentIosAcquisition(result, input.options);
  };
  return Object.freeze({
    captureSnapshot,
    captureSnapshotWithCustomActions: captureSnapshot,
    captureSnapshotWithoutActiveApp: captureSnapshot,
  });
}

async function assertSnapshotObservationOwner(
  params: SnapshotInteractorBindingParams,
  input: CaptureSnapshotInput,
): Promise<void> {
  if (input.options?.observeOnly !== true) return;
  const { isHandheldAppleDevice } = await import('@agent-device/kernel/device');
  if (params.ownership === 'local' && isHandheldAppleDevice(params.device)) return;
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    'observe-only snapshot requires a local iOS or iPadOS runner.',
  );
}

export function bindLocalSnapshotInteractor(
  params: Readonly<{
    device: DeviceInfo;
    signal: AbortSignal;
    resolveInteractor: LocalSnapshotInteractorResolver;
  }>,
): SnapshotRuntimeOperations {
  return bindSnapshotInteractor({ ...params, ownership: 'local' });
}

/** Provider bindings fail closed when their exact owner no longer exposes its interactor. */
export function bindProviderSnapshotInteractor(
  params: Readonly<{
    device: DeviceInfo;
    signal: AbortSignal;
    resolveInteractor: ProviderSnapshotInteractorResolver;
    presentIosAcquisition?: SnapshotRuntimePresenter;
  }>,
): SnapshotRuntimeOperations {
  return bindSnapshotInteractor({ ...params, ownership: 'provider' });
}

function isSnapshotRuntimeAcquiredResult(
  result: SnapshotRuntimeResult,
): result is SnapshotRuntimeAcquiredResult {
  return 'stage' in result && result.stage === 'acquired';
}
