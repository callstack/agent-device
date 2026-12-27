import type { KeyboardPress } from './keyboard.ts';
import type { InteractorOperationDefinition } from './interactor-operation-binding.ts';
import type {
  Interactor,
  KeyboardDismissResult,
  KeyboardEnterResult,
  KeyboardStatusResult,
  RunnerContext,
} from './interactor-types.ts';
import type { RuntimeOperationFact, RuntimeOperationUnavailability } from './platform-runtime.ts';
import type { SnapshotRuntimeExecution } from './snapshot-runtime.ts';

export type { KeyboardDismissResult, KeyboardEnterResult, KeyboardStatusResult };

/**
 * Runner metadata that all keyboard operations use to resolve the app and command context.
 */
export type KeyboardActionInput = Readonly<{
  options?: Readonly<{ appBundleId?: string }>;
  /** Same runner metadata a capture needs; reuses that type rather than restating it. */
  execution?: SnapshotRuntimeExecution;
}>;

export type KeyboardStatusRuntimeOperations = Readonly<{
  keyboardStatus(input: KeyboardActionInput): Promise<KeyboardStatusResult>;
}>;
export type KeyboardDismissRuntimeOperations = Readonly<{
  keyboardDismiss(input: KeyboardActionInput): Promise<KeyboardDismissResult>;
}>;
export type KeyboardEnterRuntimeOperations = Readonly<{
  keyboardEnter(input: KeyboardActionInput): Promise<KeyboardEnterResult>;
}>;

export type KeyboardPressRuntimeOperations = Readonly<{
  keyboardPress(input: KeyboardActionInput & KeyboardPress): Promise<void>;
}>;

export type KeyboardRuntimeOperations = KeyboardStatusRuntimeOperations &
  KeyboardDismissRuntimeOperations &
  KeyboardEnterRuntimeOperations &
  KeyboardPressRuntimeOperations;

export type KeyboardRuntimeOperationFacts = Readonly<{
  keyboardStatus: RuntimeOperationFact;
  keyboardDismiss: RuntimeOperationFact;
  keyboardEnter: RuntimeOperationFact;
  keyboardPress: RuntimeOperationFact;
}>;

/**
 * What an owner declares about the keyboard family. No operation here is one every owner serves,
 * and several owners serve no keyboard operation at all, so every operation is optional and
 * `unsupported` names the denial an omitted cell reports. An owner with no keyboard surface states
 * that denial once instead of writing it out per operation, with the reason and hint it would
 * otherwise repeat by hand.
 *
 * Omission is a classified denial, never an unclassified cell and never an implied success: the
 * type refuses a call that does not carry `unsupported`, so no owner can leave the family blank.
 * An owner that serves one operation names it — omission means "refuses", never "the same as the
 * neighbour" — and its `unsupported` must refuse the family, not one operation of it, because
 * whatever the owner leaves unnamed reports that cell verbatim.
 */
export type KeyboardRuntimeOperationFactsInput = Readonly<{
  unsupported: RuntimeOperationUnavailability;
  status?: RuntimeOperationFact;
  dismiss?: RuntimeOperationFact;
  enter?: RuntimeOperationFact;
  press?: RuntimeOperationFact;
}>;

export function keyboardRuntimeOperationFacts(
  input: KeyboardRuntimeOperationFactsInput,
): KeyboardRuntimeOperationFacts {
  const declared = (fact: RuntimeOperationFact | undefined): RuntimeOperationFact =>
    fact ?? input.unsupported;
  return Object.freeze({
    keyboardStatus: declared(input.status),
    keyboardDismiss: declared(input.dismiss),
    keyboardEnter: declared(input.enter),
    keyboardPress: declared(input.press),
  });
}

/**
 * Captures one selected owner's interactor authority for the lifetime of a request binding. The
 * owner is already chosen by the time a binder is called, so each entry point supplies its own
 * resolution and this holds only what the actions share: the runner context resolution.
 */
async function resolveKeyboardInteractor(
  signal: AbortSignal,
  resolveInteractor: (runner: RunnerContext) => Promise<Interactor>,
  input: KeyboardActionInput,
): Promise<Interactor> {
  signal.throwIfAborted();
  return await resolveInteractor({
    ...input.execution,
    appBundleId: input.options?.appBundleId,
    signal,
  });
}

const KEYBOARD_ACTION_LABELS = {
  keyboardStatus: 'keyboard status',
  keyboardDismiss: 'keyboard dismiss',
  keyboardEnter: 'keyboard enter',
  keyboardPress: 'keyboard press',
} as const satisfies Record<keyof KeyboardRuntimeOperations, string>;

/**
 * Binds whichever keyboard action `key` names against one resolved interactor. The three actions
 * differ only by which `Interactor` method they call and what it returns — both read off `key`
 * itself, so one generic body replaces three copies that differed by nothing else.
 */
export function bindKeyboardAction<
  Key extends Exclude<keyof KeyboardRuntimeOperations, 'keyboardPress'>,
>(
  key: Key,
  signal: AbortSignal,
  resolveInteractor: (runner: RunnerContext) => Promise<Interactor>,
): Pick<KeyboardRuntimeOperations, Key> {
  const action = async (input: KeyboardActionInput) => {
    const interactor = await resolveKeyboardInteractor(signal, resolveInteractor, input);
    // The guard every optional-member binder shares. Loaded on the call rather than at module
    // evaluation because this facade's eager closure is held at its merge-base size
    // (`eager-closure-budgets`); a static edge would grow it by one module.
    const { requireInteractorMethod } = await import('./interactor-operation-binding.ts');
    const method = requireInteractorMethod(interactor[key], KEYBOARD_ACTION_LABELS[key]);
    return await (method as () => Promise<unknown>).call(interactor);
  };
  return Object.freeze({ [key]: action }) as Pick<KeyboardRuntimeOperations, Key>;
}

function bindKeyboardPress(
  signal: AbortSignal,
  resolveInteractor: (runner: RunnerContext) => Promise<Interactor>,
): KeyboardPressRuntimeOperations {
  return Object.freeze({
    keyboardPress: async (input: KeyboardActionInput & KeyboardPress) => {
      const interactor = await resolveKeyboardInteractor(signal, resolveInteractor, input);
      const { requireInteractorMethod } = await import('./interactor-operation-binding.ts');
      const press = requireInteractorMethod(
        interactor.keyboardPress,
        KEYBOARD_ACTION_LABELS.keyboardPress,
      );
      await press.call(interactor, { key: input.key, modifiers: input.modifiers });
    },
  });
}

/** The family's rows for the interactor-operation adapters: one fact, one bind call. */
export const KEYBOARD_INTERACTOR_OPERATIONS = [
  {
    operation: 'keyboardStatus',
    label: KEYBOARD_ACTION_LABELS.keyboardStatus,
    bind: (signal, resolve) => bindKeyboardAction('keyboardStatus', signal, resolve),
  },
  {
    operation: 'keyboardDismiss',
    label: KEYBOARD_ACTION_LABELS.keyboardDismiss,
    bind: (signal, resolve) => bindKeyboardAction('keyboardDismiss', signal, resolve),
  },
  {
    operation: 'keyboardEnter',
    label: KEYBOARD_ACTION_LABELS.keyboardEnter,
    bind: (signal, resolve) => bindKeyboardAction('keyboardEnter', signal, resolve),
  },
  {
    operation: 'keyboardPress',
    label: KEYBOARD_ACTION_LABELS.keyboardPress,
    bind: bindKeyboardPress,
  },
] as const satisfies readonly InteractorOperationDefinition<KeyboardRuntimeOperations>[];
