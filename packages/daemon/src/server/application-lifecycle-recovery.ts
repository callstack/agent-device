import type { RuntimeHintsApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import {
  finalizeApplicationCloseRuntimeUse,
  finalizeApplicationCloseWithRuntimeHintClearUse,
} from '@agent-device/contracts/application-lifecycle-runtime-plan';
import {
  type DeviceBinding,
  type DeviceRuntimeGateway,
  type RuntimeFacts,
  type RuntimeOperationKey,
  PLATFORM_RUNTIME_REASONS,
  narrowDeviceBinding,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import { AppError, errorMessage } from '@agent-device/kernel/errors';
import type { SessionState } from '../core/session-state.ts';
import { requiresRuntimeHintsClear } from '../sessions/session-runtime.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../core/request-runtime-binding.ts';

type SessionFinalization = Readonly<{
  inspectFacts: InspectDeviceRuntimeFacts;
  bind: BindDeviceRuntime;
  session: SessionState;
  stateDir: string;
  runtimeHints: RuntimeHintsApplicationInput;
  onRuntimeHintsCleared?: () => void;
  daemonShutdown?: boolean;
}>;

async function finalizeSessionApplicationLifecycle(params: SessionFinalization): Promise<void> {
  const { inspectFacts, bind, session, stateDir, runtimeHints } = params;
  const input = {
    ...finalizationInput(session, stateDir),
    ...(params.daemonShutdown ? { daemonShutdown: true } : {}),
  };
  const facts = await inspectFacts(session.device);
  const clearHints = requiresRuntimeHintsClear(runtimeHints);
  const required: readonly RuntimeOperationKey<PlatformRuntimeOperations>[] = clearHints
    ? finalizeApplicationCloseWithRuntimeHintClearUse.required
    : finalizeApplicationCloseRuntimeUse.required;
  // Rebinding an ended provider session would prevent lease release. Skip native cleanup
  // only when the owner reports that every required operation ended with the session.
  if (
    session.lease?.leaseProvider &&
    facts.device.providerMode === 'provider-runtime' &&
    required.every((key) => {
      const fact = facts.operations[key];
      return (
        fact !== undefined &&
        !fact.available &&
        fact.reason === PLATFORM_RUNTIME_REASONS.providerSessionUnavailable.reason
      );
    })
  ) {
    if (clearHints) params.onRuntimeHintsCleared?.();
    return;
  }
  assertLifecycleFacts(facts, required, session);
  if (!clearHints) {
    const runtime = await bind(session.device, finalizeApplicationCloseRuntimeUse);
    await runtime.operations.finalizeApplicationClose(input);
    return;
  }
  const runtime = await bind(session.device, finalizeApplicationCloseWithRuntimeHintClearUse);
  await runtime.operations.finalizeApplicationClose(input);
  await runtime.operations.clearRuntimeHints({ ...runtimeHints, endingSession: true });
  params.onRuntimeHintsCleared?.();
}

/**
 * Finish a persisted session's lifecycle-owned resources when the daemon, not a request, owns the
 * teardown. The selected owner is admitted from eager facts, then bound through the provider-first
 * gateway exactly once. A platform finalization failure remains primary over binding disposal failure.
 *
 * `daemonLeaving` is the one axis that decides what happens to a healthy execution host, and it
 * defaults to `true` because every existing caller is the daemon on its way out, which hands a
 * healthy host to the gateway's final shutdown phase. A daemon that stays alive — the #2833
 * idle-session expiry — has no successor and passes `false`, taking the ordinary-close path that
 * stops the host and releases its lease instead of parking it until process exit.
 */
export async function finalizeDaemonSessionApplicationLifecycle(params: {
  gateway: DeviceRuntimeGateway<PlatformRuntimeOperations>;
  scope: PlatformRequestScope;
  session: SessionState;
  stateDir: string;
  /** The stored hints to clear and the app they are bound to, else the session's app. */
  runtimeHints: RuntimeHintsApplicationInput;
  onRuntimeHintsCleared?: () => void;
  daemonLeaving?: boolean;
}): Promise<void> {
  const { gateway, scope, session, stateDir, runtimeHints } = params;
  // Bound lazily so an unsupported cell still fails on facts alone, without allocating an owner.
  let binding: DeviceBinding<PlatformRuntimeOperations> | undefined;
  try {
    await finalizeSessionApplicationLifecycle({
      inspectFacts: async (device) => await gateway.inspectFacts(device),
      bind: async (device, use) => {
        binding ??= await gateway.bind({ device, intent: { kind: 'ordinary' }, scope });
        return narrowDeviceBinding(binding, use);
      },
      session,
      stateDir,
      runtimeHints,
      onRuntimeHintsCleared: params.onRuntimeHintsCleared,
      ...(params.daemonLeaving === false ? {} : { daemonShutdown: true }),
    });
  } catch (operationError) {
    try {
      await binding?.[Symbol.asyncDispose]();
    } catch (cleanupError) {
      scope.diagnostics.emit({
        level: 'error',
        phase: 'daemon_lifecycle_binding_cleanup_failed',
        data: {
          session: session.name,
          error: errorMessage(cleanupError),
          operationError: errorMessage(operationError),
        },
      });
    }
    throw operationError;
  }
  await binding?.[Symbol.asyncDispose]();
}

function assertLifecycleFacts(
  facts: RuntimeFacts<PlatformRuntimeOperations>,
  operations: readonly RuntimeOperationKey<PlatformRuntimeOperations>[],
  session: SessionState,
): void {
  for (const operation of operations) {
    const fact = facts.operations[operation];
    if (fact?.available) continue;
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      `Session lifecycle ${operation} is not supported on this device.`,
      {
        reason: fact?.reason,
        ...(fact?.hint === undefined ? {} : { hint: fact.hint }),
        deviceId: session.device.id,
      },
    );
  }
}

function finalizationInput(session: SessionState, stateDir: string) {
  return {
    appBundleId: session.appBundleId,
    surface: session.surface ?? 'app',
    retainRunner: false,
    stateDir,
  };
}
