/**
 * Pre-dispatch admission (ADR 0039) for runtime-resolved press and click: the one step between
 * resolution and the backend call. The static resolution guards have already judged the target.
 * Admission runs the motion check and owns every wait it asks for, under one request budget. The
 * budget is checked last, so no awaited work lies between admission and the send.
 *
 * A raw point has no resolved element to re-observe. A replay step's identity guard (ADR 0012
 * step 4) and a mutating `find`'s carried node (#1654) own what they resolved, and a second look
 * would replace their evidence with another observation, so those targets bypass admission.
 *
 * Once the target is at rest, a backend with a live hit test reads what receives a touch at the tap
 * point (`refuseUnreachedTarget` below). Another receiver refuses here, since the tap would land on
 * it, and so does a read that cannot tell. A tap on a SwiftUI Toggle needs two of these reads
 * (`receiversToConfirm`).
 */
import type {
  InteractionRequestTarget,
  ResolvedInteractionTarget,
} from '@agent-device/contracts/interaction';
import type { AgentDeviceRuntime, CommandContext } from '@agent-device/contracts/runtime-contract';
import type { TouchReceiverElement } from '@agent-device/contracts/selector-observation-runtime';
import {
  buildSnapshotNodeMap,
  findNearestScrollableAncestor,
  findSnapshotAncestor,
  normalizeType,
} from '@agent-device/contracts/snapshot';
import { containsPoint, intersectRects, isPositiveFiniteRect } from '@agent-device/kernel/rect';
import {
  areCapturedRectsAtSamePosition,
  isCapturedRectWithin,
} from '@agent-device/kernel/rect-center';
import {
  SNAPSHOT_COVERING_LABEL_MAX_LENGTH,
  type Point,
  type SnapshotCoveringNode,
  type SnapshotNode,
} from '@agent-device/kernel/snapshot';
import {
  AppError,
  createRequestCanceledError,
  createRequestDeadlineError,
  discloseDispatch,
} from '@agent-device/kernel/errors';
import { observeUntil, type ObservationClock } from '@agent-device/capture-kit/observe-until';
import { now, sleep, toBackendContext } from '../../runtime-common.ts';
import { INTERACTION_ERROR_REASONS } from '@agent-device/selectors/interaction-error';
import { isNestedTouchControl } from '@agent-device/selectors/interaction-targeting';
import { innerSwitchOf } from '@agent-device/selectors/interaction-touch-point';
import { resolveVisibleTouchPoint } from '@agent-device/selectors/node-touch-point';
import {
  judgeMotionLook,
  motionRefusal,
  MOVING_TARGET_GATE_SAMPLE_GAP_MS,
  reObserveTarget,
  screenMotion,
  type MotionWait,
  type MovingTargetObservation,
} from './moving-target-gate.ts';
import type { ResolveInteractionTargetParams } from './interaction-resolution-request.ts';
import { buildCoveredInteractionError } from './target-visibility-stages.ts';

/**
 * `allowNonHittableCoordinateFallback` is the Maestro replay policy: replay taps resolved bounds even
 * when the platform says the element is not hittable, so it keeps the touch receiver read out.
 */
type AdmissionOptions = CommandContext & {
  target: InteractionRequestTarget;
  allowNonHittableCoordinateFallback?: boolean;
};

export async function admitResolvedTarget(
  runtime: AgentDeviceRuntime,
  options: AdmissionOptions,
  params: ResolveInteractionTargetParams,
  resolved: ResolvedInteractionTarget,
): Promise<ResolvedInteractionTarget> {
  if (resolved.kind === 'point') return resolved;
  const node = resolved.node;
  if (!node?.rect) return resolved;
  if (params.expectedResolvedTarget || params.preresolvedTarget) return resolved;
  const budget = requestBudget(runtime, options);
  const screening = await budget.read(() => screenMotion(runtime, options, resolved));
  const admitted =
    screening.kind === 'pass'
      ? resolved
      : await awaitRest(runtime, options, params, resolved, screening.wait, budget);
  for (const receiver of receiversToConfirm(admitted, params.tap)) {
    await refuseUnreachedTarget(runtime, options, params.action, receiver, budget.read);
  }
  assertWithinBudget(budget);
  return admitted;
}

/**
 * The one hard bound of every admission wait: the request's cancellation signal and its deadline,
 * stated in the runtime clock the checks read.
 */
type AdmissionBudget = Readonly<{
  signal: AbortSignal | undefined;
  deadlineMs: number;
  clock: ObservationClock;
  /**
   * Runs one awaited read with the budget checked before and after it. With `until: 'deadline'`,
   * the read receives a signal that also aborts at the request deadline, so a read in flight ends
   * there and refuses.
   */
  read<T>(read: (signal: AbortSignal | undefined) => Promise<T>, until?: 'deadline'): Promise<T>;
  /** The refusal of a wait the remaining request time cannot cover, before any send. */
  deadlineRefusal(): AppError;
}>;

function requestBudget(runtime: AgentDeviceRuntime, options: CommandContext): AdmissionBudget {
  const signal = options.signal ?? runtime.signal;
  // The first read that runs until the deadline arms its timer. The timer arms only within its
  // 32-bit range; a later, infinite or absent deadline is still held by the clock checks.
  let deadlineSignals:
    | Readonly<{ read: AbortSignal | undefined; deadline: AbortSignal | undefined }>
    | undefined;
  const armDeadline = () => {
    const remainingMs = Math.max(0, Math.ceil((options.deadlineAtMs ?? Infinity) - Date.now()));
    const deadline = remainingMs <= 2 ** 31 - 1 ? AbortSignal.timeout(remainingMs) : undefined;
    const read = signal && deadline ? AbortSignal.any([signal, deadline]) : (signal ?? deadline);
    return { read, deadline };
  };
  const budget: AdmissionBudget = {
    signal,
    deadlineMs: now(runtime) + ((options.deadlineAtMs ?? Infinity) - Date.now()),
    clock: {
      now: () => now(runtime),
      sleep: async (ms) => {
        assertWithinBudget(budget);
        await sleep(runtime, ms, signal);
      },
    },
    read: async (read, until) => {
      assertWithinBudget(budget);
      const { read: readSignal, deadline } = until
        ? (deadlineSignals ??= armDeadline())
        : { read: signal, deadline: undefined };
      let value;
      try {
        value = await read(readSignal);
      } catch (error) {
        if (readSignal?.aborted) assertWithinBudget(budget, deadline?.aborted || undefined);
        throw error;
      }
      assertWithinBudget(budget, deadline?.aborted || undefined);
      return value;
    },
    deadlineRefusal: () => {
      const remainingMs = Math.max(0, Math.round(budget.deadlineMs - budget.clock.now()));
      return discloseDispatch(
        createRequestDeadlineError({
          ...(options.requestId ? { requestId: options.requestId } : {}),
          remainingMs,
          hint: `The request had ${remainingMs} ms left when pre-dispatch admission stopped, so nothing was dispatched. Retry once the UI is idle, or allow the request more time.`,
        }),
        'no',
      );
    },
  };
  return budget;
}

/**
 * Refuses before any send once the request is canceled, or once its deadline passed or the
 * remaining time cannot cover the wait (`deadlineReached`).
 */
function assertWithinBudget(
  budget: AdmissionBudget,
  deadlineReached = budget.clock.now() >= budget.deadlineMs,
): void {
  const { signal } = budget;
  if (signal?.aborted) {
    const details = signal.reason instanceof AppError ? signal.reason.details : undefined;
    throw discloseDispatch(createRequestCanceledError(details, signal.reason), 'no');
  }
  if (deadlineReached) throw budget.deadlineRefusal();
}

/**
 * Looks at the target until the motion check passes or refuses. The transition window was anchored
 * by the screening; every look taken before it gives up earns a full sample gap to the next one.
 * The request deadline ends the loop whatever the window or minimum looks ask.
 */
async function awaitRest(
  runtime: AgentDeviceRuntime,
  options: CommandContext & { target: InteractionRequestTarget },
  params: ResolveInteractionTargetParams,
  resolved: Exclude<ResolvedInteractionTarget, { kind: 'point' }>,
  wait: MotionWait,
  budget: AdmissionBudget,
): Promise<ResolvedInteractionTarget> {
  const startedAtMs = budget.clock.now();
  assertWithinBudget(budget, wait.firstLookAtMs >= budget.deadlineMs);
  if (wait.firstLookAtMs > startedAtMs) await budget.clock.sleep(wait.firstLookAtMs - startedAtMs);
  const loopStartedAtMs = budget.clock.now();
  let restingSinceMs = loopStartedAtMs;
  const observed = await observeUntil<
    MovingTargetObservation,
    Exclude<ReturnType<typeof judgeMotionLook>, { kind: 'wait' }>
  >({
    initial: wait.initial,
    capture: () =>
      budget.read(
        (signal) => reObserveTarget(runtime, { ...options, signal }, params, wait.initial),
        'deadline',
      ),
    verdict: (look, previous) => {
      const verdict = judgeMotionLook(look, previous, restingSinceMs, wait.policy);
      if (verdict.kind !== 'wait') return { kind: 'done', result: verdict };
      restingSinceMs = verdict.restingSinceMs;
      if (look.observedAtMs >= wait.giveUpAtMs) return { kind: 'continue' };
      return {
        kind: 'continue',
        budgetMs: look.observedAtMs - loopStartedAtMs + MOVING_TARGET_GATE_SAMPLE_GAP_MS,
      };
    },
    schedule: {
      intervalMs: MOVING_TARGET_GATE_SAMPLE_GAP_MS,
      budgetMs: wait.giveUpAtMs - loopStartedAtMs,
      minPolls: wait.policy.minLooks,
    },
    clock: budget.clock,
    deadlineMs: budget.deadlineMs,
  });
  const waitedMs = budget.clock.now() - startedAtMs;
  switch (observed.kind) {
    case 'failed':
      throw observed.error;
    case 'deadline':
      assertWithinBudget(budget);
      throw budget.deadlineRefusal();
    case 'expired':
      throw motionRefusal(
        resolved,
        observed.last?.measured ? observed.last.rect : undefined,
        waitedMs,
      );
    case 'done':
      if (observed.result.kind === 'pass') return observed.result.admitted;
      throw motionRefusal(resolved, undefined, waitedMs);
  }
}

type ReceiverCheck = ResolvedInteractionTarget & { toggleOwner?: SnapshotNode };

type ResolvedElementTarget = Exclude<ResolvedInteractionTarget, { kind: 'point' }>;

/**
 * What the touch receiver read has to confirm. The switch inside a SwiftUI Toggle has no name, and
 * neither has anything above it, so a read there cannot tell one Toggle from another. The Toggle is
 * read at its own point by name first, then the switch at the tap point by place.
 */
function receiversToConfirm(
  resolved: ResolvedInteractionTarget,
  tap: boolean | undefined,
): ReceiverCheck[] {
  if (!tap || resolved.kind === 'point' || !resolved.node || !resolved.preAction) return [resolved];
  const innerSwitch = innerSwitchOf(resolved.node);
  if (!innerSwitch) return [resolved];
  const own = resolveVisibleTouchPoint(resolved.node, resolved.preAction.nodes);
  if (own.kind !== 'resolved') return [resolved];
  return [
    { ...resolved, point: own.point },
    { ...resolved, node: innerSwitch, toggleOwner: resolved.node },
  ];
}

/**
 * Whether the hit at the switch is the named SwiftUI Toggle around it. iOS can report that Toggle at
 * both of its points, and a touch at the switch then still flips it.
 */
function isEnclosingToggle(
  receiver: TouchReceiverElement,
  toggleOwner: SnapshotNode | undefined,
): boolean {
  return (
    toggleOwner !== undefined &&
    receiver.type === 'Switch' &&
    isNamedToggle(toggleOwner) &&
    hasReceiverIdentity(receiver, toggleOwner) &&
    areCapturedRectsAtSamePosition(receiver.rect, toggleOwner.rect)
  );
}

// Without an identifier, a label that only repeats the value is no name.
function isNamedToggle(node: SnapshotNode): boolean {
  if (normalizeReceiverText(node.identifier)) return true;
  const label = normalizeReceiverText(node.label);
  return (
    node.role === 'SwiftUI.AccessibilityNode' &&
    label !== '' &&
    label !== normalizeReceiverText(node.value)
  );
}

// An identifier decides alone. A receiver that reports none is matched by label.
function hasReceiverIdentity(receiver: TouchReceiverElement, node: SnapshotNode): boolean {
  const identifier = normalizeReceiverText(receiver.identifier);
  if (identifier) return identifier === normalizeReceiverText(node.identifier);
  const label = normalizeReceiverText(receiver.label);
  return label !== '' && label === normalizeReceiverText(node.label);
}

/**
 * Refuses before any dispatch unless the touch at the admitted point reaches the target. A nested
 * control, the shape of a swipe action beside its row, refuses as not hittable, since revealing
 * it is the recovery. `read` carries the admission budget.
 */
async function refuseUnreachedTarget(
  runtime: AgentDeviceRuntime,
  options: AdmissionOptions,
  action: ResolveInteractionTargetParams['action'],
  resolved: ReceiverCheck,
  read: <T>(
    read: (signal: AbortSignal | undefined) => Promise<T>,
    until?: 'deadline',
  ) => Promise<T>,
): Promise<void> {
  const probe = runtime.backend.probeTouchReceiver;
  if (options.allowNonHittableCoordinateFallback === true || !probe) return;
  if (resolved.kind === 'point') return;
  const { node, point } = resolved;
  const rect = node?.rect;
  if (!node || !rect || !point) return;
  const parent =
    (node.type === 'Button' || node.type === 'Link') && node.parentIndex !== undefined
      ? resolved.preAction?.nodes.find((candidate) => candidate.index === node.parentIndex)
      : undefined;
  const verdict = await read(
    (signal) =>
      probe.call(runtime.backend, toBackendContext(runtime, { ...options, signal }), {
        node: { ...node, rect },
        ...(parent?.type === 'StaticText' || parent?.type === 'PopUpButton' ? { parent } : {}),
        point,
      }),
    'deadline',
  );
  if (verdict.kind === 'target' || verdict.kind === 'inapplicable') return;
  if (verdict.kind === 'other') {
    if (isEnclosingToggle(verdict.receiver, resolved.toggleOwner)) return;
    const error = otherReceiverRefusal(resolved, node, point, action, verdict.receiver);
    if (error) throw error;
    return;
  }
  throw unconfirmedReceiverRefusal(resolved, node);
}

function otherReceiverRefusal(
  resolved: ResolvedElementTarget,
  node: NonNullable<ResolvedElementTarget['node']>,
  point: Point,
  action: ResolveInteractionTargetParams['action'],
  receiver: TouchReceiverElement,
): AppError | undefined {
  const nodes = resolved.preAction?.nodes;
  if (resolved.kind === 'ref' && isCapturedCellButton(resolved.completeTree, node, receiver)) {
    return undefined;
  }
  if (
    nodes &&
    (isVirtualContainerHost(nodes, node, receiver) ||
      isNonOverlappingTabBarSibling(nodes, node, point, receiver))
  ) {
    return undefined;
  }
  if (!nodes || !isNestedTouchControl(nodes, node)) {
    return coveredRefusal(resolved, node, action, receiver);
  }
  return targetRefusal(
    resolved,
    node,
    INTERACTION_ERROR_REASONS.targetNotHittable.reason,
    'is not hittable: a tap would land on another element.',
    'Reveal the control (for example swipe its row), then take a fresh snapshot -i.',
  );
}

function isCapturedCellButton(
  completeTree: readonly SnapshotNode[] | undefined,
  node: SnapshotNode,
  receiver: TouchReceiverElement,
): boolean {
  if (!completeTree || node.type !== 'Cell' || normalizeReceiverText(node.identifier)) return false;
  const label = normalizeReceiverText(node.label);
  const identifier = normalizeReceiverText(receiver.identifier);
  if (!label || !identifier) return false;
  const cells = completeTree.filter(
    (candidate) =>
      candidate.type === 'Cell' && areCapturedRectsAtSamePosition(candidate.rect, node.rect),
  );
  const cell = cells[0];
  if (
    cells.length !== 1 ||
    !cell ||
    normalizeReceiverText(cell.label) !== label ||
    normalizeReceiverText(cell.identifier)
  )
    return false;
  const nodes = [...completeTree];
  const byIndex = buildSnapshotNodeMap(nodes);
  return (
    nodes.filter((candidate) => {
      if (candidate.type !== 'Button' || normalizeReceiverText(candidate.identifier) !== identifier)
        return false;
      if (
        normalizeReceiverText(candidate.label) !== label ||
        normalizeReceiverText(candidate.label) !== normalizeReceiverText(receiver.label) ||
        !areCapturedRectsAtSamePosition(candidate.rect, cell.rect) ||
        !areCapturedRectsAtSamePosition(candidate.rect, receiver.rect)
      )
        return false;
      return (
        findSnapshotAncestor(nodes, candidate, byIndex, (ancestor) =>
          ancestor.type === 'Cell' || normalizeReceiverText(ancestor.identifier) ? ancestor : null,
        ) === cell
      );
    }).length === 1
  );
}

function unconfirmedReceiverRefusal(
  resolved: ResolvedElementTarget,
  node: NonNullable<ResolvedElementTarget['node']>,
): AppError {
  const recovery = unnamedTargetAtScrollEdge(resolved)
    ? 'If the target is clipped, scroll it fully into view, then take a fresh snapshot -i and retry.'
    : 'Take a fresh snapshot -i and retry.';
  return targetRefusal(
    resolved,
    node,
    INTERACTION_ERROR_REASONS.targetReceiverUnconfirmed.reason,
    'could not be confirmed as the element a tap would reach.',
    `${recovery} If it refuses again, inspect with screenshot. A coordinate press skips this check, so use one only at a point the screenshot shows uncovered.`,
  );
}

function isVirtualContainerHost(
  nodes: SnapshotNode[],
  node: SnapshotNode,
  receiver: TouchReceiverElement,
): boolean {
  if (isNestedTouchControl(nodes, node)) return false;
  if (!isPositiveFiniteRect(node.rect)) return false;
  if (!node.identifier?.trim() && !node.label?.trim()) return false;
  if (receiver.identifier?.trim() || receiver.label?.trim()) return false;
  const container = receiver.virtualContainer;
  if (!container) return false;
  const containerId = container.identifier.trim();
  if (!containerId || !isPositiveFiniteRect(container.rect)) return false;
  if (
    !isCapturedRectWithin(node.rect, receiver.rect) ||
    !isCapturedRectWithin(node.rect, container.rect) ||
    areCapturedRectsAtSamePosition(receiver.rect, node.rect)
  ) {
    return false;
  }
  const matched = findSnapshotAncestor(nodes, node, buildSnapshotNodeMap(nodes), (ancestor) =>
    ancestor.identifier?.trim() === containerId &&
    isPositiveFiniteRect(ancestor.rect) &&
    areCapturedRectsAtSamePosition(ancestor.rect, container.rect)
      ? ancestor
      : null,
  );
  return matched !== null && matched !== undefined;
}

// iOS 27 detached prominent UITabBar items can answer hit-tests at a sibling tab's center;
// admit only when the receiver matches a non-overlapping sibling under the same TabBar ancestor.
function isNonOverlappingTabBarSibling(
  nodes: SnapshotNode[],
  node: SnapshotNode,
  point: Point,
  receiver: TouchReceiverElement,
): boolean {
  if (!isPositiveFiniteRect(node.rect) || !isPositiveFiniteRect(receiver.rect)) return false;
  if (
    !containsPoint(node.rect, point.x, point.y) ||
    containsPoint(receiver.rect, point.x, point.y)
  ) {
    return false;
  }
  if (!isTabBarItemNode(node) || isNestedTouchControl(nodes, node)) return false;
  const nodeByIndex = buildSnapshotNodeMap(nodes);
  const tabBar = findTabBarAncestor(nodes, node, nodeByIndex);
  if (!tabBar) return false;
  const receiverId = normalizeReceiverText(receiver.identifier);
  const receiverLabel = normalizeReceiverText(receiver.label);
  if (!receiverId && !receiverLabel) return false;
  return nodes.some((candidate) => {
    if (candidate.index === node.index || !isPositiveFiniteRect(candidate.rect)) return false;
    if (!isTabBarItemNode(candidate) || containsPoint(candidate.rect, point.x, point.y)) {
      return false;
    }
    if (findTabBarAncestor(nodes, candidate, nodeByIndex)?.index !== tabBar.index) return false;
    if (!areCapturedRectsAtSamePosition(receiver.rect, candidate.rect)) return false;
    const candidateId = normalizeReceiverText(candidate.identifier);
    if (receiverId !== candidateId) return false;
    const candidateLabel = normalizeReceiverText(candidate.label);
    return receiverId
      ? !receiverLabel || !candidateLabel || receiverLabel === candidateLabel
      : receiverLabel === candidateLabel;
  });
}

function findTabBarAncestor(
  nodes: SnapshotNode[],
  candidate: SnapshotNode,
  nodeByIndex: ReadonlyMap<number, SnapshotNode>,
): SnapshotNode | null {
  const result = findSnapshotAncestor<SnapshotNode | false>(
    nodes,
    candidate,
    nodeByIndex,
    (ancestor) => {
      const type = normalizeType(ancestor.type ?? '');
      const role = normalizeType(ancestor.role ?? '');
      if (type === 'tabbar' || role === 'uitabbar') return ancestor;
      return type === 'other' || type === 'group' ? null : false;
    },
  );
  return result || null;
}

function isTabBarItemNode(node: SnapshotNode): boolean {
  const type = normalizeType(node.type ?? '');
  const role = normalizeType(node.role ?? '');
  return (
    type === 'button' || type === 'tab' || role === '_uitabbutton' || role === 'uitabbarbutton'
  );
}

function normalizeReceiverText(text: string | undefined): string {
  return text?.replaceAll(/\s+/g, ' ').trim() ?? '';
}

function unnamedTargetAtScrollEdge(resolved: ResolvedElementTarget): boolean {
  const { node, preAction } = resolved;
  if (!node || node.label?.trim() || node.identifier?.trim() || !preAction) return false;
  const rect = node.rect;
  if (!isPositiveFiniteRect(rect)) return false;
  const viewport = findNearestScrollableAncestor(node, buildSnapshotNodeMap(preAction.nodes))?.rect;
  if (!isPositiveFiniteRect(viewport) || !intersectRects(rect, viewport)) return false;
  return (
    touchesScrollEdge(rect.x, rect.width, viewport.x, viewport.width) ||
    touchesScrollEdge(rect.y, rect.height, viewport.y, viewport.height)
  );
}

function touchesScrollEdge(
  start: number,
  size: number,
  viewportStart: number,
  viewportSize: number,
): boolean {
  return (
    size < viewportSize &&
    (Math.round(start) === Math.round(viewportStart) ||
      Math.round(start + size) === Math.round(viewportStart + viewportSize))
  );
}

function targetSubject(resolved: ResolvedElementTarget) {
  const selector = resolved.target.kind === 'selector' ? resolved.target.selector : undefined;
  const ref = resolved.target.kind === 'ref' ? resolved.target.ref : undefined;
  return { selector, ref };
}

function coveredRefusal(
  resolved: ResolvedElementTarget,
  node: NonNullable<ResolvedElementTarget['node']>,
  action: ResolveInteractionTargetParams['action'],
  receiver: TouchReceiverElement,
): AppError {
  const { selector, ref } = targetSubject(resolved);
  const name = receiver.label?.trim() || receiver.identifier?.trim();
  const coveredBy: SnapshotCoveringNode = {
    kind: 'element',
    ...(name ? { label: name.slice(0, SNAPSHOT_COVERING_LABEL_MAX_LENGTH) } : {}),
    rect: receiver.rect,
    ...(isCapturedRectWithin(receiver.rect, node.rect) ? { insideTarget: true as const } : {}),
  };
  return buildCoveredInteractionError({
    label: selector !== undefined ? `Selector ${selector}` : `Ref ${ref ?? `@${node.ref}`}`,
    node: {
      ...node,
      ref: node.ref ?? ref?.replace(/^@/, '') ?? '',
      interactionBlocked: 'covered',
      coveredBy,
    },
    action,
    ...(selector !== undefined ? { selector } : {}),
  });
}

function targetRefusal(
  resolved: ResolvedElementTarget,
  node: NonNullable<ResolvedElementTarget['node']>,
  reason: string,
  message: string,
  hint: string,
): AppError {
  const { selector, ref } = targetSubject(resolved);
  const name = node.label?.trim() || node.identifier?.trim() || selector || ref;
  return discloseDispatch(
    new AppError('COMMAND_FAILED', `"${name}" ${message}`, {
      reason,
      ...(selector !== undefined ? { selector } : { ref }),
      ...(node.rect ? { rect: node.rect } : {}),
      hint,
    }),
    'no',
  );
}
