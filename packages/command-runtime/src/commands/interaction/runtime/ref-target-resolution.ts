import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
import type {
  SnapshotAddressableNode,
  RawSnapshotNode,
  SnapshotKeyboardBandFact,
  SnapshotNode,
} from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import {
  findNodeByRef,
  hasSnapshotRef,
  normalizeRef,
  splitRefGenerationSuffix,
} from '@agent-device/kernel/snapshot';
import { resolveRectCenter } from '@agent-device/kernel/rect-center';
import { readSnapshotCompleteTree } from '@agent-device/contracts/capture';
import type {
  AgentDeviceRuntime,
  CommandContext,
  CommandSessionRecord,
} from '@agent-device/contracts/runtime-contract';
import { STALE_REF_HINT } from '@agent-device/selectors';
import type { InteractionSnapshot } from './interaction-snapshot-capture.ts';
import { requireSnapshotSession } from './selector-read-shared.ts';
import { findNodeByLabel } from '@agent-device/capture-kit/snapshot-node-lookup';
import { surfaceScopedNodes } from '@agent-device/capture-kit/snapshot-baseline';
import type {
  InteractionRequestTarget,
  PreresolvedInteractionTarget,
  RefObservationSource,
  ResolvedInteractionTarget,
  SurfaceScopedNodes,
} from '@agent-device/contracts/interaction';
import { INTERACTION_ERROR_REASONS } from '@agent-device/selectors/interaction-error';
import { resolveNodeTouchPoint } from '@agent-device/selectors/node-touch-point';
import { localIdentitiesEqual, readNodeLocalIdentity } from '@agent-device/ad-script';
import type { ResolveInteractionTargetParams } from './interaction-resolution-request.ts';
import { assertReplayTargetResolution } from './replay-target-guard.ts';
import {
  buildRefResolution,
  describeResolvedInteractionNode,
  type ResolvedRefNode,
} from './resolution-disclosure.ts';
import { offscreenRefFailure } from '@agent-device/selectors/interaction-offscreen';
import {
  runInteractionPipelineStages,
  throwIfOffscreenInteractionTarget,
} from './target-visibility-stages.ts';

/** The node a ref target acts on, plus the tree the shared guards read it against. */
type RefResolution = {
  tree: SurfaceScopedNodes;
  resolved: ResolvedRefNode;
  completeTree?: readonly RawSnapshotNode[];
  /** The keyboard band the capture of `tree.nodes` measured, when it measured one (#2660). */
  keyboard?: SnapshotKeyboardBandFact;
  /**
   * Which tree `resolved.node` was read from, as the reconciliation decided it (ADR 0014, "Mutation admission and read behavior").
   * Absent for a caller-carried node (#1654), which no reconciliation of this module chose.
   */
  adoptedFrom?: RefObservationSource;
  /** True only when `tree` is the caller's still-active complete ref frame (ADR 0014). */
  competitorRefsActionable?: boolean;
};

/**
 * #1654: adopt the node the caller already resolved instead of resolving the
 * same `@ref` a second time. This replaces the LOOKUP only — every guard below
 * still runs, against the caller's tree, at the symbols the ADR 0011
 * `runtime-ref` cells name.
 *
 * `exact` is truthful only when all three pieces of carried provenance agree:
 * the positional ref, the payload ref, and the node's own ref. Fail closed if
 * future internal plumbing lets them drift.
 */
function adoptPreresolvedRefTarget(
  target: Extract<InteractionRequestTarget, { kind: 'ref' }>,
  preresolved: PreresolvedInteractionTarget,
): RefResolution {
  const ref = normalizeRef(target.ref);
  if (!ref) throw new AppError('INVALID_ARGS', `Invalid ref: ${target.ref}`);
  const carriedRef = normalizeRef(preresolved.ref);
  if (
    carriedRef !== ref ||
    !hasSnapshotRef(preresolved.node) ||
    normalizeRef(preresolved.node.ref) !== ref ||
    !preresolved.tree.nodes.includes(preresolved.node)
  ) {
    throw new AppError(
      'COMMAND_FAILED',
      'Internal find target provenance does not match the interaction ref',
    );
  }
  return {
    tree: preresolved.tree,
    ...(preresolved.keyboard ? { keyboard: preresolved.keyboard } : {}),
    resolved: buildRefResolution(ref, preresolved.node, 'exact'),
  };
}

async function readRefResolution(
  runtime: AgentDeviceRuntime,
  options: CommandContext,
  target: Extract<InteractionRequestTarget, { kind: 'ref' }>,
): Promise<RefResolution> {
  const capture = await resolveSnapshotForRef(runtime, options, target);
  return {
    tree: surfaceScopedNodes(capture.snapshot),
    ...(capture.snapshot.keyboard ? { keyboard: capture.snapshot.keyboard } : {}),
    ...(capture.adoptedFrom ? { adoptedFrom: capture.adoptedFrom } : {}),
    resolved: capture.resolved,
    completeTree: capture.completeTree,
    competitorRefsActionable:
      capture.frameComplete &&
      capture.sameFrameTree &&
      splitRefGenerationSuffix(target.ref)?.generation === undefined,
  };
}

export async function resolveRefInteractionTarget(
  runtime: AgentDeviceRuntime,
  options: CommandContext,
  target: Extract<InteractionRequestTarget, { kind: 'ref' }>,
  params: ResolveInteractionTargetParams,
): Promise<ResolvedInteractionTarget> {
  const { tree, keyboard, resolved, adoptedFrom, completeTree, competitorRefsActionable } =
    params.preresolvedTarget
      ? adoptPreresolvedRefTarget(target, params.preresolvedTarget)
      : await readRefResolution(runtime, options, target);
  const nodes = tree.nodes;
  // #1542: point/response read from the returned (possibly rescue-patched) node.
  const { node: visibleNode, tapPoint: point } = await runInteractionPipelineStages({
    policy: params.pipeline,
    nodes,
    ...(keyboard ? { keyboard } : {}),
    node: resolved.node,
    action: params.action,
    label: `Ref ${target.ref}`,
    hooks: {
      onResolved: (node, tree) => assertReplayTargetResolution(node, tree, params),
      offscreen: async (node, tree) =>
        await throwIfOffscreenInteractionTarget(
          runtime,
          options,
          node,
          tree,
          offscreenRefFailure(target.ref, params.action),
          params.tap,
        ),
    },
    resolveTapPoint: (node) =>
      resolveNodeTouchPoint(node, nodes, {
        tap: params.tap,
        invalidMessage: `Ref ${target.ref} has no usable bounds`,
        blockedTargetLabel: `Ref ${target.ref}`,
        blockedTargetDetails: { ref: `@${normalizeRef(target.ref) ?? node.ref}` },
        competitorRefsActionable: competitorRefsActionable === true,
      }),
  });
  const targetResolution: ResolvedInteractionTarget = {
    kind: 'ref',
    point,
    target: { kind: 'ref', ref: `@${resolved.ref}` },
    ...(adoptedFrom ? { adoptedFrom } : {}),
    ...describeResolvedInteractionNode(
      runtime,
      visibleNode,
      tree,
      params.action,
      resolved.resolution,
    ),
  };
  // Command results spread resolved targets. Keep the private capture out of that public shape.
  if (completeTree)
    Object.defineProperty(targetResolution, 'completeTree', { value: completeTree });
  return targetResolution;
}

/** What the frame model decided for one `@ref`: the node to act on, the tree it came from, and why. */
type RefObservationReconciliation = InteractionSnapshot & {
  resolved: ResolvedRefNode;
  /** Which of the candidate trees `resolved.node` was read from: what the rule chose. */
  adoptedFrom: RefObservationSource;
  sameFrameTree: boolean;
  frameComplete: boolean;
  completeTree?: readonly RawSnapshotNode[];
};

async function resolveSnapshotForRef(
  runtime: AgentDeviceRuntime,
  options: CommandContext,
  target: Extract<InteractionRequestTarget, { kind: 'ref' }>,
): Promise<RefObservationReconciliation> {
  const { session, snapshot: frameTree } = await requireSnapshotSession(runtime, options.session);

  const fallbackLabel = target.fallbackLabel ?? '';
  const outcome = tryResolveRefNode(frameTree.nodes, target.ref, {
    fallbackLabel,
  });
  // ADR 0014: missing authorized-frame evidence FAILS. It must not fall through
  // to a fresh capture and accept the same ref body from a newer tree — that is
  // exactly the positional-coincidence retarget the frame model forbids. A stale
  // read is observable and recoverable; a stale mutation can act on the wrong
  // element. The caller re-observes (snapshot) or uses a selector.
  if (outcome.kind !== 'resolved') {
    throw refMissRefusal(outcome, target.ref, runtime.backend.platform);
  }
  const capture = reconcileFreshObservation({
    platform: runtime.backend.platform,
    session,
    frameTree,
    target,
    fallbackLabel,
    authorized: outcome.resolved,
  });
  return {
    ...capture,
    sameFrameTree: capture.snapshot === frameTree,
    frameComplete: session.refFrameComplete !== false,
    completeTree: readSnapshotCompleteTree(frameTree.nodes),
  };
}

/**
 * ADR 0014, "Mutation admission and read behavior": separate Android freshness from ref authorization. The frame
 * tree names WHICH node `@eN` authorizes. When a freshness (or other read-only)
 * capture has advanced the operational observation past the frame, adopt the
 * observation's node — its fresh on-screen coordinates — ONLY when its local
 * identity still matches the authorized node. That covers the legitimate case of
 * an element that merely moved. If the identity differs (a different element now
 * sits at that index) or the ref is absent from the observation, keep the
 * authorized frame node so a positional coincidence cannot retarget the action.
 */
function reconcileFreshObservation(params: {
  platform: string;
  session: CommandSessionRecord;
  frameTree: SnapshotState;
  target: Extract<InteractionRequestTarget, { kind: 'ref' }>;
  fallbackLabel: string;
  authorized: ResolvedRefNode;
}): Omit<RefObservationReconciliation, 'sameFrameTree' | 'frameComplete'> {
  const { session, frameTree, target, fallbackLabel, authorized } = params;
  const observation = session.snapshot;
  if (!observation) {
    return { snapshot: frameTree, resolved: authorized, adoptedFrom: 'authorized-frame' };
  }
  if (observation === frameTree) {
    return { snapshot: frameTree, resolved: authorized, adoptedFrom: 'observation' };
  }
  const identified = reconcileAndroidIdentifiedObservation({ ...params, observation });
  if (identified) return identified;
  const observed = tryResolveRefNode(observation.nodes, target.ref, { fallbackLabel });
  if (
    observed.kind === 'resolved' &&
    localIdentitiesEqual(
      readNodeLocalIdentity(authorized.node),
      readNodeLocalIdentity(observed.resolved.node),
    )
  ) {
    return { snapshot: observation, resolved: observed.resolved, adoptedFrom: 'observation' };
  }
  return { snapshot: frameTree, resolved: authorized, adoptedFrom: 'authorized-frame' };
}

function reconcileAndroidIdentifiedObservation(params: {
  platform: string;
  frameTree: SnapshotState;
  observation: SnapshotState;
  authorized: ResolvedRefNode;
}): Omit<RefObservationReconciliation, 'sameFrameTree' | 'frameComplete'> | undefined {
  const { platform, frameTree, observation, authorized } = params;
  if (platform !== 'android' || !authorized.node.identifier || !authorized.node.bundleId)
    return undefined;
  if (
    surfaceScopedNodes(frameTree).surfaceBundleId !==
    surfaceScopedNodes(observation).surfaceBundleId
  )
    return undefined;
  const identity = readNodeLocalIdentity(authorized.node);
  const matches = (node: SnapshotNode) =>
    localIdentitiesEqual(identity, readNodeLocalIdentity(node));
  if (frameTree.nodes.filter(matches).length !== 1) return undefined;
  const candidates = observation.nodes.filter(
    (node) => hasSnapshotRef(node) && node.bundleId === authorized.node.bundleId && matches(node),
  );
  const node = candidates[0];
  if (candidates.length !== 1 || !node || !hasSnapshotRef(node))
    return { snapshot: frameTree, resolved: authorized, adoptedFrom: 'authorized-frame' };
  return {
    snapshot: observation,
    resolved: buildRefResolution(
      authorized.ref,
      node,
      authorized.resolution.kind === 'label-fallback' ? 'label-fallback' : 'exact',
    ),
    adoptedFrom: 'observation',
  };
}

/** The runtime-ref resolver: `exact` for a resolved `@ref`, `label-fallback` for trailing-label recovery. */
/**
 * What one tree makes of a ref: the node it authorizes (exact, or the trailing-label recovery), a
 * node it lists (by ref or by that label) that has no usable centre, or no node at all. The two
 * misses are distinct outcomes so a caller can name a stale ref and an unactionable target apart.
 */
export type RefResolutionOutcome =
  | { kind: 'resolved'; resolved: ResolvedRefNode }
  | { kind: 'unusable'; node: SnapshotNode }
  | { kind: 'missing' };

export function tryResolveRefNode(
  nodes: SnapshotState['nodes'],
  refInput: string,
  options: {
    fallbackLabel: string;
  },
): RefResolutionOutcome {
  const ref = normalizeRef(refInput);
  if (!ref) throw new AppError('INVALID_ARGS', `Invalid ref: ${refInput}`);
  const refNode = findNodeByRef(nodes, ref);
  if (isUsableResolvedNode(refNode)) {
    return { kind: 'resolved', resolved: buildRefResolution(ref, refNode, 'exact') };
  }
  const fallbackNode =
    options.fallbackLabel.length > 0 ? findNodeByLabel(nodes, options.fallbackLabel) : null;
  if (isUsableResolvedNode(fallbackNode)) {
    return { kind: 'resolved', resolved: buildRefResolution(ref, fallbackNode, 'label-fallback') };
  }
  const found = refNode ?? fallbackNode;
  return found ? { kind: 'unusable', node: found } : { kind: 'missing' };
}

/**
 * The refusal for a ref the frame could not authorize: a ref no node carries is stale or was never
 * issued (`ref_not_found`); a ref whose node is listed but has no usable centre is present and
 * unactionable (`target_bounds_invalid`). Both recover the same way, a fresh observation, so both
 * carry the stale-ref hint; `details.ref` is the bare ref body either way.
 */
function refMissRefusal(
  miss: Exclude<RefResolutionOutcome, { kind: 'resolved' }>,
  refInput: string,
  platform: string,
): AppError {
  const ref = normalizeRef(refInput) ?? refInput;
  const refusal =
    miss.kind === 'unusable'
      ? new AppError('COMMAND_FAILED', `Ref ${refInput} has no usable bounds`, {
          reason: INTERACTION_ERROR_REASONS.targetBoundsInvalid.reason,
          ref,
          // A web snapshot measures no boxes, so observing again cannot help this form.
          hint:
            platform === 'web'
              ? 'A web @ref has no bounds for this form. Use click, fill or hover on the @ref without options, or target the element by selector.'
              : STALE_REF_HINT,
        })
      : new AppError('COMMAND_FAILED', `Ref ${refInput} not found`, {
          reason: INTERACTION_ERROR_REASONS.refNotFound.reason,
          ref,
          hint: STALE_REF_HINT,
        });
  return discloseDispatch(refusal, 'no');
}

function isUsableResolvedNode(
  node: SnapshotNode | null | undefined,
): node is SnapshotAddressableNode {
  if (!node) return false;
  return hasSnapshotRef(node) && resolveRectCenter(node.rect) !== null;
}
