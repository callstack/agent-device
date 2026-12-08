import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { AppError } from '@agent-device/kernel/errors';
import {
  formatPinnedRef,
  hasSnapshotRef,
  type SnapshotAddressableNode,
} from '@agent-device/kernel/snapshot';
import { isSnapshotNodeInteractionBlocked } from '@agent-device/capture-kit/snapshot-occlusion';
import { coveredInteractionDetails } from '@agent-device/selectors/interaction-error';
import type { RefFrameRejectReason, RefMutationFrame } from '../../../core/ref-frame.ts';
import { interactionErrorResponse } from './interaction-response.ts';

export function refMutationAdmissionResponse(params: {
  ref: string;
  mintedGeneration: number | undefined;
  staleRefsWarning: string | undefined;
  frame: RefMutationFrame;
}): DaemonResponse | null {
  try {
    assertRefMutationAdmitted(params);
    return null;
  } catch (error) {
    if (error instanceof AppError) {
      return interactionErrorResponse(error.code, error.message, error.details);
    }
    throw error;
  }
}

export function assertRefMutationAdmitted(params: {
  ref: string;
  mintedGeneration: number | undefined;
  staleRefsWarning?: string;
  frame: RefMutationFrame;
}): void {
  const refBody = params.ref.startsWith('@') ? params.ref.slice(1) : params.ref;
  const { admission, scope, currentGeneration } = params.frame;
  if (admission.admitted) return;

  const coveredRefs = collectCoveredRefs(params.frame);
  const coveredTarget = coveredRefs.get(refBody);
  const suggestedRef =
    admission.reason === 'plain_ref_requires_complete_frame' &&
    scope !== 'all' &&
    scope.has(refBody) &&
    !coveredTarget &&
    currentGeneration !== undefined
      ? formatPinnedRef(refBody, currentGeneration)
      : undefined;
  const replacement = settledDiffReplacement(params.frame, suggestedRef, coveredRefs);
  throw new AppError(
    'COMMAND_FAILED',
    rejectionMessage(admission.reason, params.ref, replacement),
    {
      reason: admission.reason,
      ref: params.ref,
      currentGeneration,
      scope: scope === 'all' ? 'all' : Array.from(scope),
      ...(params.mintedGeneration !== undefined
        ? { mintedGeneration: params.mintedGeneration }
        : {}),
      ...(suggestedRef ? { suggestedRef } : {}),
      ...(replacement ? { replacedBy: 'settle-diff' } : {}),
      ...(replacement?.replacementRefs ? { replacementRefs: replacement.replacementRefs } : {}),
      hint: refRecoveryHint(suggestedRef, coveredTarget, replacement, params.staleRefsWarning),
    },
  );
}

function refRecoveryHint(
  suggestedRef: string | undefined,
  coveredTarget: SnapshotAddressableNode | undefined,
  replacement: SettledDiffReplacement | undefined,
  staleRefsWarning: string | undefined,
): string {
  if (suggestedRef) return `Retry with the exact emitted ref ${suggestedRef}.`;
  if (!coveredTarget) return replacement?.hint ?? staleRefsWarning ?? REJECTION_HINT;
  const { hint } = coveredInteractionDetails(coveredTarget);
  return replacement?.replacementRefs ? `${hint} ${replacement.hint}` : hint;
}

function collectCoveredRefs({ admission, scope, tree }: RefMutationFrame) {
  const coveredRefs = new Map<string, SnapshotAddressableNode>();
  if (
    admission.admitted ||
    admission.reason !== 'plain_ref_requires_complete_frame' ||
    scope === 'all' ||
    !tree
  ) {
    return coveredRefs;
  }
  for (const node of tree.nodes) {
    if (hasSnapshotRef(node) && scope.has(node.ref) && isSnapshotNodeInteractionBlocked(node)) {
      coveredRefs.set(node.ref, node);
    }
  }
  return coveredRefs;
}

const REJECTION_HINT =
  'Capture a fresh interactive snapshot (snapshot -i) or use a stable selector, then retry.';

/**
 * The settled-diff replacement of a plain-ref refusal (#4571): the refusal names the diff
 * that replaced the frame and hands back any uncovered refs that diff issued, each pinned
 * to the same epoch (#4853 paste-ready standard). Undefined for every other refusal shape.
 */
type SettledDiffReplacement = {
  issued: 'none' | 'covered' | 'uncovered';
  /** `details.replacementRefs`; absent when there is no replacement list to offer. */
  replacementRefs: string[] | undefined;
  /** The replacement hint; absent when the refusal keeps the recapture guidance. */
  hint: string | undefined;
};

function settledDiffReplacement(
  frame: RefMutationFrame,
  suggestedRef: string | undefined,
  coveredRefs: ReadonlyMap<string, SnapshotAddressableNode>,
): SettledDiffReplacement | undefined {
  if (
    frame.admission.admitted ||
    frame.admission.reason !== 'plain_ref_requires_complete_frame' ||
    frame.origin !== 'settle-diff'
  ) {
    return undefined;
  }
  const epoch = frame.currentGeneration;
  const issuedRefs = frame.scope === 'all' ? [] : Array.from(frame.scope);
  const uncoveredRefs = issuedRefs.filter((body) => !coveredRefs.has(body));
  const issued =
    uncoveredRefs.length > 0 ? 'uncovered' : issuedRefs.length > 0 ? 'covered' : 'none';
  const replacementRefs =
    suggestedRef === undefined && uncoveredRefs.length > 0 && epoch !== undefined
      ? uncoveredRefs.map((body) => formatPinnedRef(body, epoch))
      : undefined;
  return {
    issued,
    replacementRefs,
    hint: replacementRefs
      ? settleReplacementHint(replacementRefs)
      : issued === 'covered'
        ? 'Dismiss the overlay or scroll to uncover the target, then capture a fresh interactive snapshot (snapshot -i).'
        : undefined,
  };
}

/** The replacement route for a settled-diff frame: the diff's issued refs, ready to paste. */
function settleReplacementHint(replacementRefs: string[]): string {
  const list = replacementRefs.join(', ');
  return replacementRefs.length === 1
    ? `Retry with the ref the settled diff issued: ${list} — or capture a fresh interactive snapshot (snapshot -i).`
    : `Retry with one of the refs the settled diff issued: ${list} — or capture a fresh interactive snapshot (snapshot -i).`;
}

function rejectionMessage(
  reason: RefFrameRejectReason,
  ref: string,
  replacement: SettledDiffReplacement | undefined,
): string {
  switch (reason) {
    case 'ref_frame_expired':
      return `Ref ${ref} belongs to an expired ref frame — a device action since the snapshot invalidated it`;
    case 'ref_generation_mismatch':
      return `Ref ${ref} was minted from a superseded snapshot generation`;
    case 'plain_ref_requires_complete_frame': {
      if (!replacement) {
        return `Ref ${ref} needs a complete snapshot — the current frame only authorizes its emitted refs`;
      }
      const message = `Ref ${ref} needs a complete snapshot — a settled diff replaced the ref frame and`;
      if (replacement.issued === 'covered') return `${message} issued only covered refs`;
      if (replacement.issued === 'none') return `${message} issued no refs`;
      return `${message} only authorizes its issued refs`;
    }
    case 'ref_not_issued':
      return `Ref ${ref} was not issued by the current ref frame`;
  }
}
