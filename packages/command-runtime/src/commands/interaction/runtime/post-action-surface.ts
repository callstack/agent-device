import { summarizeAxEvidence } from '@agent-device/capture-kit/snapshot-evidence';
import { isEditableRole, stateMarkers } from '@agent-device/capture-kit/snapshot-lines';
import type {
  InteractionEvidence,
  PostActionSurfaceChange,
  SurfaceScopedNodes,
} from '@agent-device/contracts/interaction';
import {
  APP_SURFACE,
  iosSystemSurfaceTransitionDisclosure,
} from '@agent-device/contracts/ios-system-surface';

/**
 * The surface question every post-action observation owes (#2438): iOS serves an in-place system
 * surface — a web sign-in or Apple Pay sheet hosted out of the app's process — over a
 * still-foreground app, so a capture of the sheet and a capture of the app describe DIFFERENT
 * surfaces. Comparing their node
 * digests yields a meaningless "changed" verdict, and diffing them presents a whole-surface
 * replacement as an in-surface diff, with refs.
 *
 * Both `--verify` and `--settle` route their comparison through this module, so the refusal and its
 * disclosure cannot hold on one route and drop on the other.
 */

/**
 * The transition between the two compared captures, or `undefined` when both describe the same
 * surface and an ordinary same-surface comparison is therefore valid. An absent baseline has no
 * surface to disagree with, so it reports no transition.
 */
export function resolvePostActionSurfaceChange(
  baseline: SurfaceScopedNodes | undefined,
  after: SurfaceScopedNodes,
): PostActionSurfaceChange | undefined {
  if (!baseline || baseline.surfaceBundleId === after.surfaceBundleId) return undefined;
  const surfaces = {
    from: baseline.surfaceBundleId ?? APP_SURFACE,
    to: after.surfaceBundleId ?? APP_SURFACE,
  };
  return { ...surfaces, disclosure: iosSystemSurfaceTransitionDisclosure(surfaces) };
}

/**
 * A surface transition is itself a change. Within a surface, compare control state separately
 * so the public digest stays stable and no control values enter the evidence.
 */
export function summarizePostActionEvidence(
  after: SurfaceScopedNodes,
  baseline: SurfaceScopedNodes | undefined,
): InteractionEvidence {
  const summary = summarizeAxEvidence(after.nodes);
  const surfaceChange = resolvePostActionSurfaceChange(baseline, after);
  if (surfaceChange) return { ...summary, changedFromBefore: true, surfaceChange };
  if (baseline === undefined) return summary;
  return {
    ...summary,
    changedFromBefore:
      summary.digest !== summarizeAxEvidence(baseline.nodes).digest ||
      controlStateChanged(baseline, after),
  };
}

function controlStateChanged(before: SurfaceScopedNodes, after: SurfaceScopedNodes): boolean {
  const previous = controlStateKeys(before);
  const current = controlStateKeys(after);
  return previous.length !== current.length || previous.some((key, i) => key !== current[i]);
}

// Use capture order only to distinguish controls with the same digest tuple.
function controlStateKeys({ nodes }: SurfaceScopedNodes): string[] {
  const keys: string[] = [];
  const occurrences = new Map<string, number>();
  for (const node of nodes) {
    const identity = JSON.stringify([node.type ?? '', node.label ?? '', node.identifier ?? '']);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);

    const markers = stateMarkers(node);
    const value = isEditableRole(node) ? '' : (node.value ?? '');
    if (!value && markers.length === 0) continue;
    keys.push(JSON.stringify([identity, occurrence, value, ...markers]));
  }
  return keys.sort();
}

/**
 * What `--settle` says instead of a diff it refuses to build: the transition itself, then the
 * observation the caller should take to read the surface that is now on screen.
 */
export function crossSurfaceSettleHint(change: PostActionSurfaceChange): string {
  return `${change.disclosure} The settled tree and the pre-action tree describe different surfaces (${change.from} → ${change.to}), so no settled diff or refs are shown; take a snapshot to read the current surface.`;
}
