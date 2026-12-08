import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import type { ReasonTable } from '@agent-device/kernel/errors';
import {
  expiredRefFrame,
  issuedRefFrame,
  PRISTINE_REF_FRAME,
  type RefFrame,
  type RefFrameOrigin,
  type RefFrameScope,
  type RefFrameState,
} from './ref-frame-slot.ts';
import type { SessionState } from './session-state.ts';
import { retireMovingTargetBaseline } from './deferred-interaction-outcome.ts';

const runtimeRevisions = new WeakMap<SessionState, number>();
const outdatedObservations = new WeakSet<SnapshotState>();

/**
 * ADR 0014 session ref-frame lifetime — the authorization model for mutation
 * refs, kept distinct from the latest operational observation (`session.snapshot`).
 *
 * A session owns at most one **ref frame**: the namespace whose refs a caller
 * may use to target a mutation. This module is the single owner of the frame's
 * transitions and of the admission decision; the frame value itself is declared in
 * `ref-frame-slot.ts`, below this module and the session record. The frame epoch reuses
 * the existing `snapshotGeneration`/`refsGeneration` counter and the `@e12-s42` pin grammar
 * for wire compatibility.
 *
 * The frame is expired at the device side-effect seam, carries a non-`all`
 * issuance scope after a partial publication, and its admission matrix is
 * enforced fail-closed on every platform before dispatch (ADR 0014, "Mutation admission and read behavior").
 * Read-only ref staleness comes from frame state instead of a coarse client-stale marker.
 * An expired frame warns for any ref; an active frame warns only when a pinned ref's
 * generation differs from the frame epoch (execution/session-snapshot.ts,
 * `resolveRefStalenessWarning`).
 */

/**
 * Typed admission-failure reasons, evaluated in this order so the caller can
 * distinguish "capture a complete snapshot" from "use the emitted pinned ref".
 */
export const REF_FRAME_REASONS = {
  // A device action since the snapshot expired the ref frame, so a mutation using its refs is
  // refused; a read that still has retained evidence answers with a staleness warning instead.
  frameExpired: { reason: 'ref_frame_expired' },
  // The pinned ref was minted from a snapshot generation that a newer one superseded.
  generationMismatch: { reason: 'ref_generation_mismatch' },
  // A plain ref needs a complete frame. Retry with the pinned ref in `details.suggestedRef` when
  // present; otherwise capture a fresh interactive snapshot or use a stable selector.
  plainRefRequiresCompleteFrame: { reason: 'plain_ref_requires_complete_frame' },
  // The current ref frame did not issue this ref, so it no longer names a node.
  notIssued: { reason: 'ref_not_issued' },
} as const satisfies ReasonTable<'ref frames'>;

export type RefFrameRejectReason =
  (typeof REF_FRAME_REASONS)[keyof typeof REF_FRAME_REASONS]['reason'];

export type RefFrameAdmission =
  | { admitted: true }
  | { admitted: false; reason: RefFrameRejectReason };

/**
 * The session's current frame, as one comparable value. Identity changes on
 * every transition and only on a transition, so a caller holding an earlier
 * frame can tell whether authority moved with a single `===`.
 */
export function refFrame(session: SessionState): RefFrame {
  return session.refFrame ?? PRISTINE_REF_FRAME;
}

/**
 * The frame epoch exposed to clients as `refsGeneration`. Frozen at issuance so
 * a later read-only capture that advances the observation counter
 * (`snapshotGeneration`) does not shift the epoch a valid pin is compared
 * against. Falls back to `snapshotGeneration` for pre-frame sessions.
 */
export function refFrameEpoch(session: SessionState): number | undefined {
  return refFrame(session).generation ?? session.snapshotGeneration;
}

/**
 * The tree that minted the frame's refs, retained so a ref resolves to the node
 * the caller was authorized against rather than to whatever now sits at that
 * index in a newer observation. Undefined before any issuance.
 */
export function refFrameTree(session: SessionState): SnapshotState | undefined {
  return refFrame(session).tree;
}

/**
 * Expire the current frame at a device side-effect seam (ADR 0014). The frame
 * transition is idempotent by identity: an effect crossed while already expired
 * leaves the SAME frame in place (the runtime revision below still advances, one
 * per effect, because that is what tracks effects). Call this SYNCHRONOUSLY,
 * immediately before awaiting the operation that may change device-visible
 * element identity, so that a post-dispatch failure (timeout, connection loss,
 * ambiguous error) still leaves the frame expired — there is no success-only
 * rollback.
 *
 * Crossing the seam also clears the scoped-snapshot lineage (`snapshotScopeSource`,
 * ADR 0014): a mutation breaks the consecutive `snapshot -s @ref` chain, so a
 * later repeated scoped snapshot cannot borrow stale lineage across a device
 * side effect.
 */
export function expireRefFrame(session: SessionState): void {
  advanceSessionRuntimeRevision(session);
  markSessionSnapshotOutdated(session);
  session.refFrame = expiredRefFrame(refFrame(session));
  session.snapshotScopeSource = undefined;
  // #3471: a side effect no resolved target was aimed through leaves a tree predating an unmeasured
  // change, so it cannot screen a later press.
  retireMovingTargetBaseline(session);
}

/**
 * Record that the device was observed or changed after the session's stored tree was
 * captured: a side-effect seam above, or a native read that produces no tree (such as `wait
 * text`'s owner text reading). An outdated tree stays the session's latest stored observation,
 * but a selector read never reuses it in place of a capture.
 */
export function markSessionSnapshotOutdated(session: SessionState): void {
  if (session.snapshot) outdatedObservations.add(session.snapshot);
}

export function isOutdatedObservation(snapshot: SnapshotState): boolean {
  return outdatedObservations.has(snapshot);
}

/**
 * Monotonic, daemon-private revision for side-effect lineage. Unlike the
 * client-visible snapshot/ref generations, this advances for every possible
 * device mutation, including another mutation while the ref frame is already
 * expired. Internal observation evidence uses it to refuse publication after
 * any intervening side-effect seam.
 */
function advanceSessionRuntimeRevision(session: SessionState): number {
  const next = readSessionRuntimeRevision(session) + 1;
  runtimeRevisions.set(session, next);
  return next;
}

export function readSessionRuntimeRevision(session: SessionState): number {
  return runtimeRevisions.get(session) ?? 0;
}

/**
 * Re-authorize a complete frame with scope `all` (ADR 0014). This is the only
 * transition that restores plain-ref mutation after an expiry, and it is
 * reserved for a COMPLETE namespace publication (the snapshot command). Partial
 * publications (`find`, settled diffs, replay divergence) and internal read
 * captures never call it, so a partial result cannot restore broad authority.
 *
 * Retention and epoch semantics are shared with partial issuance; see
 * {@link activateRefFrame}.
 */
export function activateCompleteRefFrame(session: SessionState): void {
  activateRefFrame(session, 'all', 'complete');
}

/**
 * ADR 0014 partial issuance: activate a frame that authorizes ONLY `scope`, the set of ref
 * bodies a `find`, settled diff, or replay divergence screen actually returned. A plain ref
 * then requires a complete frame, and a pinned ref outside the set is rejected.
 *
 * The caller decides whether a partial result should supersede existing authority — an
 * empty result must not (see `markSessionPartialRefsIssued`) — but the transition itself
 * belongs here, with the complete form, because the two differ only in scope.
 */
export function activatePartialRefFrame(
  session: SessionState,
  scope: ReadonlySet<string>,
  origin: RefFrameOrigin = 'partial',
): void {
  activateRefFrame(session, scope, origin);
}

/**
 * Both issuance forms land here because they differ only in scope, and because the frame is
 * one value: an `active` state paired with a stale tree resolves refs against a namespace
 * nobody authorized, and a frame pinned to the wrong generation invalidates correct pins.
 *
 * Retains the just-published tree (`session.snapshot`) as the frame's immutable source by
 * SHARED reference — no deep copy (ADR 0014 performance). A later read-only capture advances
 * `session.snapshot` without disturbing this tree, so a ref keeps resolving against the
 * namespace that authorized it.
 */
function activateRefFrame(
  session: SessionState,
  scope: RefFrameScope,
  origin: RefFrameOrigin,
): void {
  session.refFrame = issuedRefFrame({
    scope,
    tree: session.snapshot,
    generation: session.snapshotGeneration,
    origin,
  });
}

export function refFrameState(session: SessionState): RefFrameState {
  return refFrame(session).state;
}

/**
 * Which publication minted the frame (`ref-frame-slot.ts`). Diagnostic only: refusal text
 * and details read it (#4571); admission never does. Undefined before any issuance.
 */
export function refFrameOrigin(session: SessionState): RefFrameOrigin | undefined {
  return refFrame(session).origin;
}

export function refFrameScope(session: SessionState): RefFrameScope {
  return refFrame(session).scope;
}

export type RefMutationFrame = {
  admission: RefFrameAdmission;
  scope: RefFrameScope;
  currentGeneration: number | undefined;
  origin: RefFrameOrigin | undefined;
  tree: SnapshotState | undefined;
};

export function readRefMutationFrame(params: {
  session: SessionState;
  ref: string;
  mintedGeneration: number | undefined;
}): RefMutationFrame {
  const refBody = params.ref.startsWith('@') ? params.ref.slice(1) : params.ref;
  return {
    admission: admitRefMutation({
      session: params.session,
      refBody,
      mintedGeneration: params.mintedGeneration,
    }),
    scope: refFrameScope(params.session),
    currentGeneration: refFrameEpoch(params.session),
    origin: refFrameOrigin(params.session),
    tree: refFrameTree(params.session),
  };
}

/**
 * The ADR 0014 mutation-admission matrix, evaluated in reason order. Pure over
 * the session's frame fields; it does not itself read the operational
 * observation, so an internal read capture cannot admit or reject a mutation by
 * positional coincidence.
 *
 * `refBody` is the plain ref body (no `@`, no `-s<n>` suffix). `mintedGeneration`
 * is the generation carried by a pinned input (`@e12-s42`), or `undefined` for a
 * plain ref.
 */
export function admitRefMutation(params: {
  session: SessionState;
  refBody: string;
  mintedGeneration: number | undefined;
}): RefFrameAdmission {
  const { session, refBody, mintedGeneration } = params;

  if (refFrameState(session) === 'expired') {
    return { admitted: false, reason: REF_FRAME_REASONS.frameExpired.reason };
  }

  if (mintedGeneration !== undefined && mintedGeneration !== refFrameEpoch(session)) {
    return { admitted: false, reason: REF_FRAME_REASONS.generationMismatch.reason };
  }

  const scope = refFrameScope(session);
  if (scope !== 'all') {
    if (mintedGeneration === undefined) {
      return { admitted: false, reason: REF_FRAME_REASONS.plainRefRequiresCompleteFrame.reason };
    }
    if (!scope.has(refBody)) {
      return { admitted: false, reason: REF_FRAME_REASONS.notIssued.reason };
    }
  }

  return { admitted: true };
}

/**
 * ADR 0014 read evidence: a partial frame retains its source tree only as evidence for the refs it
 * issued. Any other ref body, plain or pinned, was minted from a tree that frame superseded, so
 * resolving it there would bind whatever node now holds that number (#1076, #4686). Reads stay
 * fail-open with a warning everywhere else; only this case has no evidence to read.
 */
export function admitRefRead(session: SessionState, refBody: string): RefFrameAdmission {
  const scope = refFrameScope(session);
  if (scope !== 'all' && !scope.has(refBody)) {
    return { admitted: false, reason: REF_FRAME_REASONS.notIssued.reason };
  }
  return { admitted: true };
}
