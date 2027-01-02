import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import {
  runtimeSubjectFact,
  type BoundDeviceRuntime,
  type RuntimeOperationKey,
  type RuntimeOperationUnavailability,
  type RuntimeUse,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
  RuntimeAdmissionBindings,
} from './request-runtime-binding.ts';
import { ensureBoundDeviceReady } from './request-runtime-binding.ts';
import type { DaemonCommandContext } from './context.ts';
import type { ResolvedGenericExecution } from './generic-leaf-execution.ts';
import { type DaemonFailureResponse, errorResponse } from '@agent-device/kernel/contracts';

export const RUNTIME_GATEWAY_REASONS = {
  // The daemon was composed without the runtime gateway, admission ledger, or diagnostics service
  // this command needs.
  missing: { reason: 'runtime-gateway-missing' },
} as const satisfies ReasonTable<'daemon runtime'>;

/** Builds the failure a command reports when its exact device cell does not admit an operation. */
export type UnavailableRuntimeResponse = (
  unavailable: RuntimeOperationUnavailability,
  operation: RuntimeOperationKey<PlatformRuntimeOperations>,
) => DaemonFailureResponse;

export type AdmittedRuntimeGateway =
  | Readonly<{ type: 'response'; response: DaemonFailureResponse }>
  | Readonly<{ type: 'admitted'; bind: BindDeviceRuntime }>;

export type RuntimeAdmission<Use> =
  | Readonly<{ type: 'response'; response: DaemonFailureResponse }>
  | Readonly<{ type: 'runtime'; runtime: BoundDeviceRuntime<Use> }>;

export type RuntimeAdmissionRequest = RuntimeAdmissionBindings &
  Readonly<{
    /** Command wording for the default unsupported message, e.g. `open`, `runtime port-reverse`. */
    command: string;
    device: DeviceInfo;
    required: readonly RuntimeOperationKey<PlatformRuntimeOperations>[];
    /** The subject every required operation must serve, such as the setting `settings` names. */
    subject?: string;
    /** Narrower forms of `subject` this request takes; an owner refuses only the forms it lists. */
    subjectForms?: readonly string[];
    unavailableResponse?: UnavailableRuntimeResponse;
    readinessScope?: PlatformRequestScope;
  }>;

export type { RuntimeAdmissionBindings };

/** The owner has no live session for the device, so a session record must not answer for it. */
export function ownerHoldsNoLiveSession(reason: unknown): boolean {
  return reason === PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason;
}

/**
 * The one refusal the daemon reports when a device's exact runtime owner did not admit an
 * operation. Both seams — this generic route and the request-scoped session handlers — build their
 * `UNSUPPORTED_OPERATION` here, so the `<command> is not supported on this device` sentence, the
 * typed `details.reason`, and the hint have a single owner and one wire shape. `support` names
 * where the refused operation runs, in `details.supportedOn` and after the owner's hint.
 */
export function unsupportedOperationResponse(
  command: string,
  unavailable: RuntimeOperationUnavailability,
  support?: Readonly<{ operation: string; targets: readonly string[] }>,
): DaemonFailureResponse {
  const where = support
    ? `${support.operation} is available on ${TARGET_LIST.format(support.targets)}.`
    : undefined;
  const hint = [unavailable.hint, where].filter(Boolean).join(' ');
  return errorResponse(
    'UNSUPPORTED_OPERATION',
    `${command} is not supported on this device`,
    { reason: unavailable.reason, ...(support ? { supportedOn: support.targets } : {}) },
    hint ? { hint } : undefined,
  );
}

const TARGET_LIST = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * The one facts-admission seam every migrated command route shares. It performs exactly one
 * side-effect-free inspection and hands back the binding gateway only once the exact device cell
 * admits every operation the caller's plan will invoke, so no route can dispatch first and
 * discover a missing sibling operation afterwards.
 */
export async function admitRuntimeOperations(
  request: RuntimeAdmissionRequest,
): Promise<AdmittedRuntimeGateway> {
  const inspect = requireFactsInspection(request.inspectFacts);
  const facts = await inspect(request.device, request.required);
  for (const operation of request.required) {
    const operationFact = facts.operations[operation] ?? {
      available: false as const,
      reason: 'owner-capability-missing' as const,
    };
    const fact =
      request.subject === undefined
        ? operationFact
        : runtimeSubjectFact(operationFact, request.subject, request.subjectForms);
    if (fact.available) continue;
    const response = request.unavailableResponse
      ? request.unavailableResponse(fact, operation)
      : unsupportedOperationResponse(request.command, fact);
    return { type: 'response', response };
  }
  return { type: 'admitted', bind: requireDeviceBinding(request.bindDevice) };
}

/**
 * Facts admission plus binding for a route whose plan resolves to a single use. Routes that pick
 * one of several exactly-typed uses admit with {@link admitRuntimeOperations} and bind their
 * selected use themselves.
 */
export async function admitRuntimeUse<
  const Required extends readonly RuntimeOperationKey<PlatformRuntimeOperations>[],
  const Preferred extends readonly Exclude<
    RuntimeOperationKey<PlatformRuntimeOperations>,
    Required[number]
  >[],
  const Conditional extends readonly Exclude<
    RuntimeOperationKey<PlatformRuntimeOperations>,
    Required[number] | Preferred[number]
  >[],
>(
  request: Omit<RuntimeAdmissionRequest, 'required'> &
    Readonly<{
      use: RuntimeUse<PlatformRuntimeOperations, Required, Preferred, Conditional>;
    }>,
): Promise<
  RuntimeAdmission<RuntimeUse<PlatformRuntimeOperations, Required, Preferred, Conditional>>
> {
  const admitted = await admitRuntimeOperations({ ...request, required: request.use.required });
  if (admitted.type === 'response') return admitted;
  const runtime = await admitted.bind(request.device, request.use);
  if (request.readinessScope) {
    await ensureBoundDeviceReady(runtime, request.platformServices, request.readinessScope);
  }
  return { type: 'runtime', runtime };
}

/**
 * The generic-route admit-then-bind shape every single-use leaf shares (focus, back, home,
 * orientation, tv-remote): admit the exact owner's fact, narrow the binding, and defer execution
 * to a closure the dispatcher invokes with its resolved context. One shared shape here is what
 * keeps five near-identical leaves from drifting into five copies of the same wiring.
 */
export async function resolveBoundGenericRuntime<
  const Required extends readonly RuntimeOperationKey<PlatformRuntimeOperations>[],
  const Preferred extends readonly Exclude<
    RuntimeOperationKey<PlatformRuntimeOperations>,
    Required[number]
  >[],
  const Conditional extends readonly Exclude<
    RuntimeOperationKey<PlatformRuntimeOperations>,
    Required[number] | Preferred[number]
  >[],
>(
  request: Omit<RuntimeAdmissionRequest, 'required'> &
    Readonly<{ use: RuntimeUse<PlatformRuntimeOperations, Required, Preferred, Conditional> }>,
  execute: (
    runtime: BoundDeviceRuntime<
      RuntimeUse<PlatformRuntimeOperations, Required, Preferred, Conditional>
    >,
    dispatchContext: DaemonCommandContext,
  ) => Promise<Record<string, unknown> | void>,
): Promise<ResolvedGenericExecution> {
  const admission = await admitRuntimeUse(request);
  if (admission.type === 'response') return { ok: false, response: admission.response };
  const runtime = admission.runtime;
  return {
    ok: true,
    execute: async ({ dispatchContext }) => await execute(runtime, dispatchContext),
  };
}

function requireFactsInspection(
  inspectFacts: InspectDeviceRuntimeFacts | undefined,
): InspectDeviceRuntimeFacts {
  if (inspectFacts) return inspectFacts;
  throw new AppError('COMMAND_FAILED', 'Device runtime facts inspection is unavailable.', {
    reason: RUNTIME_GATEWAY_REASONS.missing.reason,
  });
}

function requireDeviceBinding(bindDevice: BindDeviceRuntime | undefined): BindDeviceRuntime {
  if (bindDevice) return bindDevice;
  throw new AppError('COMMAND_FAILED', 'Device runtime binding is unavailable.', {
    reason: RUNTIME_GATEWAY_REASONS.missing.reason,
  });
}
