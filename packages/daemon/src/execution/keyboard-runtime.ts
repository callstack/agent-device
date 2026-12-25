import { readKeyboardPress } from '@agent-device/contracts/input-validation';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import type {
  KeyboardActionInput,
  KeyboardDismissResult,
  KeyboardEnterResult,
  KeyboardStatusResult,
} from '@agent-device/contracts/keyboard-runtime';
import {
  keyboardDismissUse,
  keyboardEnterUse,
  keyboardPressUse,
  keyboardStatusUse,
} from '@agent-device/contracts/platform-runtime-operations';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type {
  BoundDeviceRuntime,
  RuntimeOperationKey,
  RuntimeUse,
} from '@agent-device/contracts/platform-runtime';
import { isHandheldAppleSimulator, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  isKeyboardAction,
  type KeyboardAction,
} from '@agent-device/session-journal/keyboard-actions';
import { successText } from '@agent-device/kernel/success-text';
import { isActiveProviderDevice } from '../core/provider-device-admission.ts';
import type { DaemonCommandContext } from '../core/context.ts';
import {
  admitRuntimeUse,
  type RuntimeAdmissionBindings,
  type RuntimeAdmissionRequest,
} from '../core/runtime-admission.ts';
import { runtimeExecutionFromContext } from '../core/snapshot-runtime-capture-input.ts';
import type { DaemonFailureResponse } from '@agent-device/kernel/contracts';

type KeyboardRuntimeAction = 'status' | 'dismiss' | 'enter' | 'press';

/**
 * `keyboard`'s resolve/execute split (mirrors {@link ResolvedGenericExecution} from
 * `generic-leaf-execution.ts`), but scoped to what the session route actually has: a resolved
 * command context, never a full {@link SessionState} — `keyboard status`/`dismiss` run sessionless
 * through an explicit selector, so a handler that required one would be proving something false.
 */
export type ResolvedKeyboardExecution =
  | Readonly<{ ok: false; response: DaemonFailureResponse }>
  | Readonly<{
      ok: true;
      execute: (context: DaemonCommandContext) => Promise<Record<string, unknown> | void>;
    }>;

/** `keyboard <action>`, on the same parse the retired leaf used; `get`/`return` are aliases. */
function readKeyboardAction(positionals: readonly string[]): KeyboardRuntimeAction {
  const action = (positionals[0] ?? 'status').toLowerCase();
  if (!isKeyboardAction(action)) {
    throw new AppError(
      'INVALID_ARGS',
      'keyboard requires a subcommand: status, get, dismiss, enter, return, or press',
    );
  }
  if (action === 'press' && positionals.length > 2) {
    throw new AppError('INVALID_ARGS', 'keyboard press accepts exactly one key argument');
  }
  if (action !== 'press' && positionals.length > 1) {
    throw new AppError('INVALID_ARGS', 'keyboard accepts at most one subcommand argument');
  }
  return normalizeKeyboardAction(action);
}

function normalizeKeyboardAction(action: KeyboardAction): KeyboardRuntimeAction {
  if (action === 'get') return 'status';
  if (action === 'return') return 'enter';
  return action;
}

/**
 * Every action's wire `platform` label is derived from which owner shape actually came back, not
 * re-derived from the device: each owner can only ever produce its own result `kind`, so these
 * mappings can't disagree with reality the way a separate device-platform guess could.
 */
const KEYBOARD_STATUS_PLATFORM_LABEL: Record<
  KeyboardStatusResult['kind'],
  'android' | 'harmonyos' | 'ios'
> = {
  'ime-probe': 'android',
  keyboard: 'ios',
};

const KEYBOARD_DISMISS_PLATFORM_LABEL: Record<
  KeyboardDismissResult['kind'],
  'android' | 'harmonyos' | 'ios' | 'vega'
> = {
  'ime-probe': 'android',
  mechanism: 'ios',
  acknowledged: 'harmonyos',
  'vega-back': 'vega',
};

const KEYBOARD_ENTER_PLATFORM_LABEL: Record<
  KeyboardEnterResult['kind'],
  'android' | 'harmonyos' | 'ios'
> = {
  'visibility-echo': 'ios',
  'android-acknowledged': 'android',
  'harmonyos-acknowledged': 'harmonyos',
};

function keyboardActionInput(context: DaemonCommandContext): KeyboardActionInput {
  return {
    ...(context.appBundleId === undefined ? {} : { options: { appBundleId: context.appBundleId } }),
    execution: runtimeExecutionFromContext(context),
  };
}

/**
 * The one place any of `keyboard`'s action-selected uses admits and binds: one
 * `admitRuntimeUse` call, deferred to the caller's `execute` closure exactly like
 * `resolveBoundGenericRuntime` does for the generic route — `runtime`'s type there is inferred
 * from the resolved `use` instantiation, never restated by hand. Kept local to this file rather
 * than folded into `resolveBoundGenericRuntime` itself: keyboard's execution shape
 * (`(context) => …`) is the session route's, not the generic dispatcher's
 * (`GenericPlatformExecution`) the other four leaves share.
 */
async function admitKeyboardAction<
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
    context: DaemonCommandContext,
  ) => Promise<Record<string, unknown> | void>,
): Promise<ResolvedKeyboardExecution> {
  const admission = await admitRuntimeUse(request);
  if (admission.type === 'response') return { ok: false, response: admission.response };
  const runtime = admission.runtime;
  return { ok: true, execute: (context) => execute(runtime, context) };
}

/**
 * `keyboard status`.
 *
 * The return key is projected so the wire contract holds for every owner: the two owners that read
 * a key name it, and a visible keyboard whose owner reads visibility alone (`keyboardStatus` on a
 * WebDriver session answers only that) publishes `unknown` rather than silence — an omitted
 * `returnKey` means there was no visible keyboard to report one for.
 */
function executeKeyboardStatus(
  runtime: BoundDeviceRuntime<typeof keyboardStatusUse>,
  context: DaemonCommandContext,
): Promise<Record<string, unknown>> {
  return runtime.operations.keyboardStatus(keyboardActionInput(context)).then((state) => {
    const returnKey = state.returnKey ?? (state.visible === true ? 'unknown' : undefined);
    const base = {
      platform: KEYBOARD_STATUS_PLATFORM_LABEL[state.kind],
      action: 'status',
      visible: state.visible,
      returnKey,
      ...(state.returnKeyLabel === undefined || returnKey === undefined
        ? {}
        : { returnKeyLabel: state.returnKeyLabel }),
    };
    if (state.kind === 'keyboard') return base;
    return {
      ...base,
      inputType: state.inputType,
      type: state.type,
      inputMethodPackage: state.inputMethodPackage,
      focusedPackage: state.focusedPackage,
      focusedResourceId: state.focusedResourceId,
      inputOwner: state.inputOwner,
    };
  });
}

/** `keyboard dismiss`. */
async function executeKeyboardDismiss(
  runtime: BoundDeviceRuntime<typeof keyboardDismissUse>,
  context: DaemonCommandContext,
): Promise<Record<string, unknown>> {
  const result = await runtime.operations.keyboardDismiss(keyboardActionInput(context));
  const platform = KEYBOARD_DISMISS_PLATFORM_LABEL[result.kind];
  if (result.kind === 'mechanism') {
    return {
      platform,
      action: 'dismiss',
      wasVisible: result.wasVisible,
      dismissed: result.dismissed,
      visible: result.visible,
      mechanism: result.mechanism,
      ...successText(iosKeyboardDismissMessage(result.dismissed === true, result.mechanism)),
    };
  }
  if (result.kind === 'acknowledged') {
    return { platform, action: 'dismiss', ...successText('Keyboard dismissed') };
  }
  if (result.kind === 'vega-back') {
    return {
      platform,
      action: 'dismiss',
      dismissed: result.dismissed,
      ...successText(result.dismissed ? 'Keyboard dismissed' : 'No keyboard was open'),
    };
  }
  return {
    platform,
    action: 'dismiss',
    attempts: result.attempts,
    wasVisible: result.wasVisible,
    dismissed: result.dismissed,
    visible: result.visible,
    inputType: result.inputType,
    type: result.type,
    inputMethodPackage: result.inputMethodPackage,
    focusedPackage: result.focusedPackage,
    focusedResourceId: result.focusedResourceId,
    inputOwner: result.inputOwner,
  };
}

/** `keyboard enter`. */
async function executeKeyboardEnter(
  runtime: BoundDeviceRuntime<typeof keyboardEnterUse>,
  context: DaemonCommandContext,
): Promise<Record<string, unknown>> {
  const result = await runtime.operations.keyboardEnter(keyboardActionInput(context));
  const platform = KEYBOARD_ENTER_PLATFORM_LABEL[result.kind];
  if (result.kind === 'visibility-echo') {
    return {
      platform,
      action: 'enter',
      visible: result.visible,
      wasVisible: result.wasVisible,
      ...successText('Keyboard enter pressed'),
    };
  }
  return { platform, action: 'enter', ...successText('Keyboard enter pressed') };
}

/**
 * The one place `keyboard` reaches a device (ADR 0019 §9). Exactly one action-selected use is
 * admitted and bound for the parsed action.
 */
export async function resolveBoundKeyboardRuntime(
  params: {
    device: DeviceInfo;
    hasLocalAppSession?: boolean;
    readinessScope?: PlatformRequestScope;
  } & RuntimeAdmissionBindings & { positionals: readonly string[]; modifiers?: string },
): Promise<ResolvedKeyboardExecution> {
  const action = readKeyboardAction(params.positionals);
  const { device, inspectFacts, bindDevice, platformServices, readinessScope } = params;
  if (action === 'press') {
    const press = readKeyboardPress(params.positionals[1], params.modifiers);
    return await admitKeyboardAction(
      {
        command: 'keyboard press',
        device,
        use: keyboardPressUse,
        inspectFacts,
        bindDevice,
        platformServices,
        readinessScope,
      },
      async (runtime, context) => {
        await runtime.operations.keyboardPress({ ...keyboardActionInput(context), ...press });
        return {
          platform: 'ios',
          action: 'press',
          ...press,
          ...successText('Keyboard key pressed'),
        };
      },
    );
  }
  if (params.modifiers !== undefined) {
    throw new AppError('INVALID_ARGS', '--modifiers requires keyboard press.');
  }
  if (action === 'status') {
    return await admitKeyboardAction(
      {
        command: 'keyboard status',
        device,
        use: keyboardStatusUse,
        inspectFacts,
        bindDevice,
        platformServices,
        readinessScope,
      },
      (runtime, context) => executeKeyboardStatus(runtime, context),
    );
  }
  if (action === 'dismiss') {
    return await admitKeyboardAction(
      {
        command: 'keyboard dismiss',
        device,
        use: keyboardDismissUse,
        inspectFacts,
        bindDevice,
        platformServices,
        readinessScope,
      },
      (runtime, context) => executeKeyboardDismiss(runtime, context),
    );
  }
  // A bound simulator app sends Return through the live runner, which owns reconnect
  // and boot recovery.
  const useRunnerReadiness =
    params.hasLocalAppSession &&
    isHandheldAppleSimulator(device) &&
    !isActiveProviderDevice(device);
  const resolved = await admitKeyboardAction(
    {
      command: 'keyboard enter',
      device,
      use: keyboardEnterUse,
      inspectFacts,
      bindDevice,
      platformServices,
      readinessScope: useRunnerReadiness ? undefined : readinessScope,
    },
    (runtime, context) => executeKeyboardEnter(runtime, context),
  );
  if (resolved.ok && useRunnerReadiness) {
    readinessScope?.signal.throwIfAborted();
    readinessScope?.checkDeadline?.();
  }
  return resolved;
}

// Discloses which mechanism actually resigned the keyboard (#1598): a bare "dismissed" would
// leave the caller unable to tell a vouched-for control tap from app-side coincidence.
function iosKeyboardDismissMessage(dismissed: boolean, mechanism: string | undefined): string {
  if (!dismissed) return 'Keyboard already hidden';
  if (mechanism === 'dismissKey') {
    return 'Keyboard dismissed via its dismiss key';
  }
  return 'Keyboard dismissed';
}
