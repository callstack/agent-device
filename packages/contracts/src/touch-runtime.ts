import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, discloseDispatchAfterSteps } from '@agent-device/kernel/errors';
import type { Point } from '@agent-device/kernel/snapshot';
import type { TouchReceiverTarget, TouchReceiverVerdict } from './backend.ts';
import type { ElementTextTarget } from './element-text-target.ts';
import {
  localInteractorSource,
  providerInteractorSource,
  requireInteractorMethod,
  type LocalInteractorOperationResolver,
  type ProviderInteractorOperationResolver,
} from './interactor-operation-binding.ts';
import type {
  ElementSelectorTapOptions,
  FillBackendResult,
  Interactor,
  PressPointOptions,
  RunnerContext,
} from './interactor-types.ts';
import type { RuntimeOperationFact, RuntimeOperationUnavailability } from './platform-runtime.ts';
import type { SnapshotRuntimeExecution } from './snapshot-runtime.ts';

type TouchExecutionInput = Readonly<{
  execution?: SnapshotRuntimeExecution;
  appBundleId?: string;
}>;

export type TapPointInput = TouchExecutionInput &
  Readonly<{
    point: Point;
    options: PressPointOptions;
  }>;

export type TapRefInput = TouchExecutionInput & Readonly<{ ref: string }>;

export type LongPressPointInput = TouchExecutionInput &
  Readonly<{ point: Point; durationMs?: number }>;

export type HoverPointInput = TouchExecutionInput & Readonly<{ point: Point }>;
export type HoverRefInput = TouchExecutionInput & Readonly<{ ref: string }>;

export type FillPointInput = TouchExecutionInput &
  Readonly<{
    point: Point;
    text: string;
    delayMs: number;
    allowNonHittableCoordinateFallback: boolean;
    target?: ElementTextTarget;
  }>;
export type FillRefInput = TouchExecutionInput &
  Readonly<{ ref: string; text: string; delayMs: number }>;

export type TapElementSelectorInput = TouchExecutionInput &
  Readonly<{ selector: ElementSelectorTapOptions }>;

/** The live read of what receives a touch at `target.point`, before a press (ADR 0039). */
export type ReadTouchReceiverInput = TouchExecutionInput &
  Readonly<{ target: TouchReceiverTarget; signal?: AbortSignal }>;

export type TouchRuntimeOperations = Readonly<{
  tapPoint(input: TapPointInput): Promise<Record<string, unknown> | void>;
  tapRef(input: TapRefInput): Promise<Record<string, unknown> | void>;
  longPressPoint(input: LongPressPointInput): Promise<Record<string, unknown> | void>;
  hoverPoint(input: HoverPointInput): Promise<Record<string, unknown> | void>;
  hoverRef(input: HoverRefInput): Promise<Record<string, unknown> | void>;
  fillPoint(input: FillPointInput): Promise<FillBackendResult | Record<string, unknown> | void>;
  fillRef(input: FillRefInput): Promise<FillBackendResult | Record<string, unknown> | void>;
  tapElementSelector(input: TapElementSelectorInput): Promise<Record<string, unknown> | void>;
  /**
   * The owner reads its own hit test and classifies it against the target node. It rejects when the
   * read cannot run. No interactor method backs it, so an owner that declares it binds it itself.
   */
  readTouchReceiver(input: ReadTouchReceiverInput): Promise<TouchReceiverVerdict>;
}>;

export type TouchRuntimeOperationFacts = Readonly<{
  tapPoint: RuntimeOperationFact;
  tapRef: RuntimeOperationFact;
  longPressPoint: RuntimeOperationFact;
  hoverPoint: RuntimeOperationFact;
  hoverRef: RuntimeOperationFact;
  fillPoint: RuntimeOperationFact;
  fillRef: RuntimeOperationFact;
  tapElementSelector: RuntimeOperationFact;
  readTouchReceiver: RuntimeOperationFact;
}>;

export const HOVER_UNAVAILABLE_HINT =
  'hover raises pointer hover state and is available on web targets only. On touch platforms use longpress for hold gestures.';

/**
 * What an owner declares about the touch family. `tap`, `longPress` and `fill` are universally
 * implemented, so they stay required cells — a compile-time guard against an owner silently
 * dropping one. Every other operation is optional, and `unsupported` names the denial an omitted
 * cell reports: an owner that does not implement one of those already classified it, by the same
 * `unsupported` cell, with the same reason and hint it would have written out by hand. Adding a new
 * touch operation therefore costs an edit only in the owner that gained it.
 *
 * Omission is a classified denial, never an unclassified cell and never an implied success: the
 * type refuses a call that does not carry `unsupported`, so no owner can leave the family blank.
 */
export type TouchRuntimeOperationFactsInput = Readonly<{
  unsupported: RuntimeOperationUnavailability;
  tap: RuntimeOperationFact;
  tapRef?: RuntimeOperationFact;
  longPress: RuntimeOperationFact;
  hover?: RuntimeOperationFact;
  hoverRef?: RuntimeOperationFact;
  fill: RuntimeOperationFact;
  fillRef?: RuntimeOperationFact;
  tapElementSelector?: RuntimeOperationFact;
  readTouchReceiver?: RuntimeOperationFact;
}>;

export function touchRuntimeOperationFacts(
  input: TouchRuntimeOperationFactsInput,
): TouchRuntimeOperationFacts {
  const declared = (fact: RuntimeOperationFact | undefined): RuntimeOperationFact =>
    fact ?? input.unsupported;
  return Object.freeze({
    tapPoint: input.tap,
    tapRef: declared(input.tapRef),
    longPressPoint: input.longPress,
    hoverPoint: withHoverRefusalHint(declared(input.hover)),
    hoverRef: withHoverRefusalHint(declared(input.hoverRef)),
    fillPoint: input.fill,
    fillRef: declared(input.fillRef),
    tapElementSelector: declared(input.tapElementSelector),
    readTouchReceiver: declared(input.readTouchReceiver),
  });
}

/** Both hover legs answer with the same redirection to longpress when they are refused. */
export function withHoverRefusalHint(fact: RuntimeOperationFact): RuntimeOperationFact {
  return fact.available
    ? fact
    : Object.freeze({ ...fact, hint: fact.hint ?? HOVER_UNAVAILABLE_HINT });
}

function runnerContext(input: TouchExecutionInput, signal: AbortSignal): RunnerContext {
  return { ...input.execution, appBundleId: input.appBundleId, signal };
}

function bindTouch(
  signal: AbortSignal,
  resolveInteractor: (runner: RunnerContext) => Promise<Interactor>,
  facts: TouchRuntimeOperationFacts,
  pause: (milliseconds: number) => Promise<void>,
): Partial<TouchRuntimeOperations> {
  const interactorFor = async (input: TouchExecutionInput) => {
    signal.throwIfAborted();
    return await resolveInteractor(runnerContext(input, signal));
  };
  const tapPoint = async (input: TapPointInput) => {
    signal.throwIfAborted();
    requireAdmittedHold(input.options, facts.longPressPoint);
    const interactor = await interactorFor(input);
    if (input.options.button !== 'primary' && interactor.alternateClick) {
      return await interactor.alternateClick(input.point, input.options.button);
    }
    if (interactor.pressPoint) {
      return await interactor.pressPoint(input.point, input.options);
    }
    return await executeGenericPress(interactor, input.point, input.options, pause);
  };
  const hoverPoint = async (input: HoverPointInput) => {
    const interactor = await interactorFor(input);
    return await requireInteractorMethod(interactor.hover, 'hoverPoint').call(
      interactor,
      input.point.x,
      input.point.y,
    );
  };
  const fillPoint = async (input: FillPointInput) => {
    const interactor = await interactorFor(input);
    return await interactor.fill(input.point.x, input.point.y, input.text, input.delayMs, {
      allowNonHittableCoordinateFallback: input.allowNonHittableCoordinateFallback,
      ...(input.target ? { target: input.target } : {}),
    });
  };
  return Object.freeze({
    ...(facts.tapPoint.available ? { tapPoint } : {}),
    ...(facts.tapRef.available
      ? {
          tapRef: async (input: TapRefInput) => {
            const interactor = await interactorFor(input);
            return await requireInteractorMethod(interactor.tapRef, 'tapRef').call(
              interactor,
              input.ref,
            );
          },
        }
      : {}),
    ...(facts.longPressPoint.available
      ? {
          longPressPoint: async (input: LongPressPointInput) => {
            const interactor = await interactorFor(input);
            return await interactor.longPress(input.point.x, input.point.y, input.durationMs);
          },
        }
      : {}),
    ...(facts.hoverPoint.available ? { hoverPoint } : {}),
    ...(facts.hoverRef.available
      ? {
          hoverRef: async (input: HoverRefInput) => {
            const interactor = await interactorFor(input);
            return await requireInteractorMethod(interactor.hoverRef, 'hoverRef').call(
              interactor,
              input.ref,
            );
          },
        }
      : {}),
    ...(facts.fillPoint.available ? { fillPoint } : {}),
    ...(facts.fillRef.available
      ? {
          fillRef: async (input: FillRefInput) => {
            const interactor = await interactorFor(input);
            return await requireInteractorMethod(interactor.fillRef, 'fillRef').call(
              interactor,
              input.ref,
              input.text,
              input.delayMs,
            );
          },
        }
      : {}),
    ...(facts.tapElementSelector.available
      ? {
          tapElementSelector: async (input: TapElementSelectorInput) => {
            const interactor = await interactorFor(input);
            return await requireInteractorMethod(
              interactor.tapElementSelector,
              'tapElementSelector',
            ).call(interactor, input.selector);
          },
        }
      : {}),
  });
}

/**
 * Two shapes of a point press ask for more than the shared series can compose. A hold is a capability
 * an owner states with its `longPressPoint` cell, so `press --hold` is refused by the same fact that
 * refuses `longpress`, carrying the owner's reason and hint.
 */
function requireAdmittedHold(options: PressPointOptions, fact: RuntimeOperationFact): void {
  if (options.holdMs <= 0 || fact.available) return;
  throw new AppError('UNSUPPORTED_OPERATION', 'press-and-hold is not supported by this runtime.', {
    reason: fact.reason,
    ...(fact.hint === undefined ? {} : { hint: fact.hint }),
  });
}

/**
 * A fused double-click is the one press shape no fact can state: facts speak per operation, and no
 * command names a double-tap operation. The interactor member is the owner's only claim, so an absent
 * one is a capability it declines — where an absent alert member is an ownership bug, because the
 * alert leg's operation was admitted and this shape never was.
 */
function requireDoubleTapMechanic(interactor: Interactor): NonNullable<Interactor['doubleTap']> {
  if (interactor.doubleTap) return interactor.doubleTap;
  throw new AppError('UNSUPPORTED_OPERATION', 'double-tap is not supported by this runtime.', {
    // Checked against the PLATFORM_RUNTIME_REASONS row type: a value import of platform-runtime.ts
    // would grow this module's eager closure.
    reason: 'owner-capability-missing' satisfies RuntimeOperationUnavailability['reason'],
    hint: 'This runtime drives single presses; use --count to repeat them.',
  });
}

async function executeGenericPress(
  interactor: Interactor,
  point: Point,
  options: PressPointOptions,
  pause: (milliseconds: number) => Promise<void>,
): Promise<Record<string, unknown> | void> {
  if (options.button !== 'primary') {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      `Bound runtime does not implement ${options.button} click.`,
    );
  }
  const doubleTap = options.doubleTap ? requireDoubleTapMechanic(interactor) : undefined;
  let first: Record<string, unknown> | void = undefined;
  let dispatchedPresses = 0;
  try {
    for (let index = 0; index < options.count; index += 1) {
      const [dx, dy] = pressJitter(index, options.jitterPx);
      const result = await pressOnce(interactor, doubleTap, point.x + dx, point.y + dy, options);
      dispatchedPresses += 1;
      first ??= result;
      if (index < options.count - 1 && options.intervalMs > 0) {
        await pause(options.intervalMs);
      }
    }
  } catch (error) {
    throw discloseDispatchAfterSteps(error, dispatchedPresses);
  }
  return first;
}

async function pressOnce(
  interactor: Interactor,
  doubleTap: NonNullable<Interactor['doubleTap']> | undefined,
  x: number,
  y: number,
  options: PressPointOptions,
): Promise<Record<string, unknown> | void> {
  if (doubleTap) return await doubleTap.call(interactor, x, y);
  if (options.holdMs > 0) return await interactor.longPress(x, y, options.holdMs);
  return await interactor.tap(x, y);
}

const PRESS_JITTER = [
  [0, 0],
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
  [1, 1],
  [-1, 1],
  [1, -1],
  [-1, -1],
] as const;

export function pressJitter(index: number, amount: number): readonly [number, number] {
  if (amount <= 0) return [0, 0];
  const [x, y] = PRESS_JITTER[index % PRESS_JITTER.length]!;
  return [x * amount, y * amount];
}

export function bindLocalTouchInteractor(
  params: Readonly<{
    device: DeviceInfo;
    signal: AbortSignal;
    resolveInteractor: LocalInteractorOperationResolver;
    facts: TouchRuntimeOperationFacts;
    pause(milliseconds: number): Promise<void>;
  }>,
): Partial<TouchRuntimeOperations> {
  return bindTouch(params.signal, localInteractorSource(params), params.facts, params.pause);
}

export function bindProviderTouchInteractor(
  params: Readonly<{
    device: DeviceInfo;
    signal: AbortSignal;
    resolveInteractor: ProviderInteractorOperationResolver;
    facts: TouchRuntimeOperationFacts;
    pause(milliseconds: number): Promise<void>;
  }>,
): Partial<TouchRuntimeOperations> {
  return bindTouch(
    params.signal,
    providerInteractorSource({ ...params, operation: 'touch' }),
    params.facts,
    params.pause,
  );
}
