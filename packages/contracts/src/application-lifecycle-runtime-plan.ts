import { defineUse } from './platform-runtime-operations.ts';
import type { RuntimeOperationName } from './runtime-operation-names.ts';

const openOperations = ['resolveOpenTarget', 'prepareApplicationOpen', 'openApplication'] as const;

export const openApplicationRuntimeUse = defineUse({ required: openOperations });
const openApplicationWithRuntimeHintApplyUse = defineUse({
  required: [...openOperations, 'applyRuntimeHints'],
});
const openApplicationWithRuntimeHintClearUse = defineUse({
  required: [...openOperations, 'clearRuntimeHints'],
});
const openApplicationWithRuntimeHintApplyAndClearUse = defineUse({
  required: [...openOperations, 'applyRuntimeHints', 'clearRuntimeHints'],
});

/** The exact native operations that open can dispatch for the selected hint policy. */
export function resolveOpenApplicationRuntimeUse(input: {
  applyRuntimeHints: boolean;
  clearRemovedRuntimeHints: boolean;
}) {
  if (input.applyRuntimeHints)
    return input.clearRemovedRuntimeHints
      ? openApplicationWithRuntimeHintApplyAndClearUse
      : openApplicationWithRuntimeHintApplyUse;
  return input.clearRemovedRuntimeHints
    ? openApplicationWithRuntimeHintClearUse
    : openApplicationRuntimeUse;
}

/**
 * How a refusal for an unavailable operation is worded. The open uses list `applyRuntimeHints`
 * after the open operations, so its refusal means that only the Metro settings are refused.
 */
export function describeRefusedOperation(
  command: string,
  operation: RuntimeOperationName,
  ownerHint: string | undefined,
) {
  if (operation !== 'applyRuntimeHints') return { command, hint: ownerHint };
  return {
    command: 'open with --metro-host, --metro-port or --bundle-url',
    hint: 'Run open without Metro settings: drop these flags, and any default from the environment, the config file or the connection.',
  };
}

/** An initial capture that failed or does not show the app can need a live state read and recovery guidance. */
export const openSnapshotFailureUse = defineUse({
  required: [],
  conditional: ['appState', 'pullDebugCrashes', 'appLogStart', 'lockScreenStatus'],
});

export const openApplicationRuntimePlanUses = Object.freeze([
  openApplicationRuntimeUse,
  openApplicationWithRuntimeHintApplyUse,
  openApplicationWithRuntimeHintClearUse,
  openApplicationWithRuntimeHintApplyAndClearUse,
  openSnapshotFailureUse,
] as const);

/** The normal lifecycle binding used by close when no native runtime-hint cleanup is pending. */
export const closeApplicationRuntimeUse = defineUse({
  required: ['closeApplication', 'finalizeApplicationClose'],
  conditional: ['shutdownTarget', 'ensureReady'],
});

/** A close with persisted native transport values requires their explicit cleanup atomically. */
export const closeApplicationWithRuntimeHintClearUse = defineUse({
  required: ['closeApplication', 'finalizeApplicationClose', 'clearRuntimeHints'],
  conditional: ['shutdownTarget', 'ensureReady'],
});

/**
 * Close resolves the target of a session on an app device before any teardown, so a target outside
 * that app is refused while the session is still intact (ADR 0035).
 */
export const resolveCloseTargetRuntimeUse = defineUse({ required: ['resolveOpenTarget'] });

// An app-only close must have a live app target, not just teardown-only lifecycle facts.
export const closeAppOnlyRuntimeUse = defineUse({
  required: [...resolveCloseTargetRuntimeUse.required, ...closeApplicationRuntimeUse.required],
  conditional: closeApplicationRuntimeUse.conditional,
});

/** Every close plan is declared at the descriptor: hint cleanup is part of close, never a sibling reach-through. */
export const closeApplicationRuntimePlanUses = Object.freeze([
  closeApplicationRuntimeUse,
  closeApplicationWithRuntimeHintClearUse,
  resolveCloseTargetRuntimeUse,
  closeAppOnlyRuntimeUse,
] as const);

/** Daemon shutdown finalizes durable lifecycle resources without issuing a second close. */
export const finalizeApplicationCloseRuntimeUse = defineUse({
  required: ['finalizeApplicationClose'],
});

/** Shutdown cleanup needs the same independently admitted native transport removal. */
export const finalizeApplicationCloseWithRuntimeHintClearUse = defineUse({
  required: ['finalizeApplicationClose', 'clearRuntimeHints'],
});

/** The Apple-only runner warm-up is a semantic lifecycle operation, not a command capability. */
export const prepareAppleRunnerRuntimeUse = defineUse({ required: ['prepareAppleRunner'] });

/** Runtime clear delegates only its native hint cleanup; set/show remain daemon session policy. */
export const clearRuntimeHintsRuntimeUse = defineUse({ required: ['clearRuntimeHints'] });

/** `runtime port-reverse` is an exact provider operation, admitted separately from hint cleanup. */
export const configureProviderPortReverseRuntimeUse = defineUse({
  required: ['configureProviderPortReverse'],
});

/** Runtime commands select one honest native effect from this descriptor-declared plan. */
export const runtimeCommandRuntimePlanUses = Object.freeze([
  clearRuntimeHintsRuntimeUse,
  configureProviderPortReverseRuntimeUse,
] as const);
