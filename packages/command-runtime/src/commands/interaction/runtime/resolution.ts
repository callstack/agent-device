import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import { AppError } from '@agent-device/kernel/errors';
import type { AgentDeviceRuntime, CommandContext } from '@agent-device/contracts/runtime-contract';
import {
  attemptSelectorResolution,
  selectorInteractionFailure,
} from './selector-target-resolution.ts';
import { captureInteractionSnapshot } from './interaction-snapshot-capture.ts';
import { containsPoint } from '@agent-device/kernel/rect';
import { createSnapshotVisibility } from '@agent-device/contracts/snapshot';
import { surfaceScopedNodes } from '@agent-device/capture-kit/snapshot-baseline';
import type {
  InteractionRequestTarget,
  InteractionPointTarget,
  ResolvedInteractionTarget,
  SurfaceScopedNodes,
} from '@agent-device/contracts/interaction';
import { describeKeyboardOccludedPointWarning } from '@agent-device/selectors/keyboard-occlusion';
import { resolveNodeTouchPoint } from '@agent-device/selectors/node-touch-point';
import type { InteractionAction } from '@agent-device/selectors/interaction-action';
import type { AimedPoint } from '@agent-device/contracts/interactor-types';
import type { Point } from '@agent-device/kernel/snapshot';
import { pointInsideRect } from '@agent-device/kernel/rect-center';
import { assertReplayTargetResolution } from './replay-target-guard.ts';
import type { ResolveInteractionTargetParams } from './interaction-resolution-request.ts';
import { resolveRefInteractionTarget } from './ref-target-resolution.ts';
import {
  buildSelectorResolutionDisclosure,
  describeResolvedInteractionNode,
} from './resolution-disclosure.ts';
import { offscreenSelectorFailure } from '@agent-device/selectors/interaction-offscreen';
import {
  runInteractionPipelineStages,
  throwIfOffscreenInteractionTarget,
} from './target-visibility-stages.ts';

export type { InteractionRequestTarget, ResolvedInteractionTarget };

/** A handle presses the box centre, which may be a child control the resolver aimed away from. */
export function aimedPoint(
  nativeRefRoute: unknown,
  resolved: ResolvedInteractionTarget,
  point: Point,
): AimedPoint {
  const node = nativeRefRoute && resolved.kind !== 'point' ? resolved.node : undefined;
  if (!node?.ref || !node.rect) return point;
  const centre = pointInsideRect(node.rect);
  return centre.x === point.x && centre.y === point.y ? { ...point, ref: node.ref } : point;
}

export async function resolveInteractionTarget(
  runtime: AgentDeviceRuntime,
  options: CommandContext & { target: InteractionRequestTarget },
  params: ResolveInteractionTargetParams,
): Promise<ResolvedInteractionTarget> {
  await assertSupportedInteractionSurface(runtime, options, params.action);

  if (options.target.kind === 'point') {
    return await resolvePointInteractionTarget(runtime, options, options.target, params);
  }

  if (options.target.kind === 'ref') {
    return await resolveRefInteractionTarget(runtime, options, options.target, params);
  }

  return await resolveSelectorInteractionTarget(runtime, options, options.target, params);
}

/**
 * The one warning a raw-coordinate tap can earn from the last-known tree: the point is outside the
 * viewport that tree captured, or the keyboard it captured covers the point. Both are disclosures,
 * not refusals — see `describeKeyboardOccludedPointWarning`.
 */
async function resolvePointTargetWarning(
  runtime: AgentDeviceRuntime,
  options: CommandContext,
  target: InteractionPointTarget,
): Promise<string | undefined> {
  const session = await runtime.sessions.get(options.session ?? 'default');
  const snapshot = session?.snapshot;
  const nodes = snapshot?.nodes;
  if (!nodes) return undefined;
  const point = { x: target.x, y: target.y };

  // The point carries no extent, so the zero-area rect only keys the viewport lookup off it.
  const viewport = createSnapshotVisibility(nodes).resolveViewport({
    x: point.x,
    y: point.y,
    width: 0,
    height: 0,
  });
  if (viewport && !containsPoint(viewport, point.x, point.y)) {
    return `Coordinates (${point.x}, ${point.y}) are outside the last-known viewport (${viewport.width}x${viewport.height}). The tap will be forwarded anyway; take a fresh snapshot if the screen changed.`;
  }
  return describeKeyboardOccludedPointWarning({
    nodes,
    point,
    viewport,
    ...(snapshot?.keyboard ? { keyboard: snapshot.keyboard } : {}),
  });
}

async function resolvePointInteractionTarget(
  runtime: AgentDeviceRuntime,
  options: CommandContext,
  target: InteractionPointTarget,
  params: ResolveInteractionTargetParams,
): Promise<ResolvedInteractionTarget> {
  const warning = await resolvePointTargetWarning(runtime, options, target);
  if (!params.captureEvidenceBaseline) {
    return {
      kind: 'point',
      point: { x: target.x, y: target.y },
      ...(warning ? { warning } : {}),
    };
  }
  const baseline = await tryCaptureEvidenceBaseline(runtime, options);
  return {
    kind: 'point',
    point: { x: target.x, y: target.y },
    ...(baseline ? { preAction: baseline } : {}),
    ...(warning ? { warning } : {}),
  };
}

async function tryCaptureEvidenceBaseline(
  runtime: AgentDeviceRuntime,
  options: CommandContext,
): Promise<SurfaceScopedNodes | undefined> {
  try {
    const capture = await captureInteractionSnapshot(runtime, options, true);
    return surfaceScopedNodes(capture.snapshot);
  } catch {
    // Evidence is best-effort: a failed baseline capture must not fail the
    // action itself. Post-action evidence (if any) will simply omit
    // changedFromBefore.
    return undefined;
  }
}

async function resolveSelectorInteractionTarget(
  runtime: AgentDeviceRuntime,
  options: CommandContext,
  target: Extract<InteractionRequestTarget, { kind: 'selector' }>,
  params: ResolveInteractionTargetParams,
): Promise<ResolvedInteractionTarget> {
  const selectorExpression = target.selector;
  const { capture, resolved } = await attemptSelectorResolution(
    runtime,
    options,
    selectorExpression,
    params,
  );
  if (!resolved || !resolved.node.rect) {
    throw await selectorInteractionFailure({
      runtime,
      nodes: capture.snapshot.nodes,
      selectorExpression,
      action: params.action,
      resolved,
    });
  }
  // #1542: see the ref-target twin in ref-target-resolution.ts.
  const selected = resolved;
  const { node: visibleNode, tapPoint: point } = await runInteractionPipelineStages({
    policy: params.pipeline,
    nodes: capture.snapshot.nodes,
    ...(capture.snapshot.keyboard ? { keyboard: capture.snapshot.keyboard } : {}),
    node: selected.node,
    action: params.action,
    label: `Selector ${selected.selector}`,
    hooks: {
      onResolved: (node, tree) => assertReplayTargetResolution(node, tree, params),
      offscreen: async (node, tree) =>
        await throwIfOffscreenInteractionTarget(
          runtime,
          options,
          node,
          tree,
          offscreenSelectorFailure(selected.selector, params.action),
          params.tap,
        ),
    },
    resolveTapPoint: (node) =>
      resolveNodeTouchPoint(node, capture.snapshot.nodes, {
        tap: params.tap,
        invalidMessage: `Selector ${resolved.selector} resolved to invalid bounds`,
        blockedTargetLabel: `Selector ${selectorExpression}`,
        blockedTargetDetails: { selector: selectorExpression },
        shellQuotedSelector: shellQuoteIfNeeded(selectorExpression),
      }),
  });
  return {
    kind: 'selector',
    point,
    target: { kind: 'selector', selector: resolved.selector },
    ...describeResolvedInteractionNode(
      runtime,
      visibleNode,
      surfaceScopedNodes(capture.snapshot),
      params.action,
      buildSelectorResolutionDisclosure(resolved, capture.snapshot.nodes),
    ),
  };
}

export async function assertSupportedInteractionSurface(
  runtime: AgentDeviceRuntime,
  options: CommandContext,
  action: InteractionAction,
): Promise<void> {
  if (runtime.backend.platform !== 'macos') return;
  const surface = await resolveInteractionSurface(runtime, options);
  if (surface !== 'desktop' && surface !== 'menubar') return;
  // Menu bar button activation is supported by the existing daemon path; text entry is not.
  if (surface === 'menubar' && (action === 'click' || action === 'press')) return;
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    `${action} is not supported on macOS ${surface} sessions yet. Open an app session to act, or use the ${surface} surface to inspect.`,
  );
}

async function resolveInteractionSurface(
  runtime: AgentDeviceRuntime,
  options: CommandContext,
): Promise<unknown> {
  const session = await runtime.sessions.get(options.session ?? 'default');
  return session?.metadata?.surface;
}
