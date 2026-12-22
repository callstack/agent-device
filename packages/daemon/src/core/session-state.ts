import type { AndroidEmulatorLaunchIdentity } from '@agent-device/contracts/device-readiness-runtime';
import type { SnapshotDiagnosticsState } from '@agent-device/contracts/capture';
import type { AppLogFailure, AppLogLiveHandle } from '@agent-device/contracts/app-log-runtime';
import type { AudioProbeLiveHandle } from '@agent-device/contracts/audio-probe-runtime';
import type { DurableResourceEnvelope } from '@agent-device/contracts/durable-resource-envelope';
import type {
  PerfNativeCaptureLiveHandle,
  PerfProfileHandoff,
} from '@agent-device/contracts/perf-runtime';
import type { ScreenRecordingLiveHandle } from '@agent-device/contracts/screen-recording-runtime';
import type { SessionAction, SessionScope, SessionSurface } from '@agent-device/contracts/session';
import type { MovingTargetBaseline } from '@agent-device/contracts/runtime-contract';
import type { DeviceClaimSessionOwnership } from '@agent-device/daemon-contracts/device-claims';
import type { SessionRuntimeHints as PublicSessionRuntimeHints } from '@agent-device/kernel/contracts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type {
  ResourceOwnershipFence,
  RuntimeOwnerRef,
} from '@agent-device/contracts/platform-runtime';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import type { PostGesturePreActionBaseline } from '@agent-device/capture-kit/post-gesture-stability';
import type { SnapshotFreshnessWindow } from '@agent-device/capture-kit/snapshot-freshness';
import type { RefFrame } from './ref-frame-slot.ts';
import type { SessionLease } from './lease-context.ts';
import type { SessionLifetimeRef } from './session-lifetime-ref.ts';
import type { ArtifactOwner } from './tenant-owned-entry.ts';
import type { SessionScriptPublicationState } from './session-script-publication-state.ts';

/**
 * The daemon's live session record and the shapes only it holds. Mutable state owned by the
 * session store and written through the modules R7 names in `scripts/layering/session-state.ts`;
 * `ref-frame.ts` owns the `refFrame` slot whose value is declared in `ref-frame-slot.ts`.
 *
 * Nothing here belongs on the wire. The request half of a dispatch lives in `daemon-request.ts`,
 * and its public-only shape is `DaemonWireRequest` in `@agent-device/contracts/command`.
 */

export type SessionRuntimeHints = PublicSessionRuntimeHints;

/**
 * One node's contribution to an interaction-surface signature. Two comparisons
 * read this, and they need different things from it, which is why both `key`
 * and `identity` exist:
 *
 * - `key` answers "is this the same node in the same state", including volatile
 *   viewport-derived state and an occurrence index. Back-to-back captures use
 *   it to decide the surface went quiet.
 * - `identity` answers "is this the same element at all", and is present only
 *   for nodes that carry one (an identifier, label or value). Comparisons
 *   across a gesture use it, because a gesture is exactly what changes the
 *   volatile state `key` folds in.
 */
export type InteractionSurfaceEntry = {
  key: string;
  /**
   * Identity-only key: what the element IS, never where it currently sits or
   * whether it is presently hittable. Undefined for anonymous layout nodes,
   * which carry no identity and can therefore only be matched by ordinal
   * position — an aliasing trap, so they are excluded from cross-gesture
   * comparison entirely.
   */
  identity?: string;
  /**
   * What the element is without the state it is in: `identity` where the node
   * has one, else its type and role. A within-container movement check compares
   * entries on this, in document order when repeated, because a state flip
   * changes `key` at the same rect and is not movement.
   */
  content: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /**
   * False for structurally fixed elements (the viewport root, keyboard
   * chrome) whose rect is invariant regardless of any gesture — shared
   * evidence limited to these is not evidence at all. See
   * `classifyBaselineSurfaceEvidence` in interaction-surface-signature.ts.
   */
  discriminating: boolean;
};

/**
 * What the session still owes because of its last mutation, before its surface can be trusted
 * again. Two mechanisms own that question and a mutation leaves room for exactly one of them, so
 * the variants are mutually exclusive by construction rather than by agreement:
 *
 * - `stabilize` — the surface is unsettled and the CAPTURE side owns settling it: the next capture
 *   runs the quiet-window loop before it returns a tree. Gesture-shaped mutations (swipe, scroll, a
 *   synthesized gesture) and an open that never read its app mark this.
 * - `recheck` — the mutation dispatched through a captured tree and its own effect may still be
 *   animating (#3471). The next action that resolves a target asks the tree it recorded whether its
 *   coordinates are still in play; captures stay plain, because nothing here is owed a wait.
 *
 * `markedAt` is when the mutation FINISHED, so the window waits out only what is left of it, and
 * writing either variant retires the other.
 */
export type DeferredSurface =
  | {
      kind: 'stabilize';
      action: string;
      /** The gesture's own positionals — wording input for the #1600 no-effect
       * warning; never re-dispatched. Always set by every writer. */
      positionals: string[];
      markedAt: number;
      /**
       * The pre-gesture surface this gesture must be judged against, bundled so a signature can
       * never travel without the key of the surface that produced it (#1569, #2438). Populated
       * only where the writer decides baseline distrust applies — Apple mobile with a non-empty
       * signature (#1542 defect 2): a post-gesture quiet-poll match that still equals this surface
       * is a stale-but-internally-consistent AX read, not proof the screen settled. Android's
       * persistent helper clears its a11y cache before every capture (#1254/#1259), so an Android
       * marker carries no baseline at all.
       */
      baseline?: PostGesturePreActionBaseline<InteractionSurfaceEntry[]>;
      /** `first-screen`: an app launch marked this record; the loop waits for its first screen. */
      readiness?: 'first-screen';
    }
  | {
      kind: 'recheck';
      /**
       * The tree the mutation resolved its target against, beside the instant the mutation
       * finished, so the next action can ask whether its own coordinates are still in play
       * (#3471). The shape is `MovingTargetBaseline` in
       * `@agent-device/contracts/runtime-contract`, declared beside the session record that carries it.
       */
      baseline: MovingTargetBaseline;
    };

/**
 * A session together with the store key that addresses it: `address` is the exact string
 * `--session` must carry to reach `session`, and it is NOT always `session.name`. An implicitly
 * cwd-scoped session is named `default` and stored under `cwd:<hash>:default`, and `--session`
 * marks the session explicit, so `--session default` addresses a different session entirely
 * (#2031/#1394). Anything that turns a session into a path, a `--session` argument, or a `close`
 * target takes this pair rather than a bare record, so it cannot be handed a session whose address
 * was never resolved.
 */
export type SessionRef = SessionLifetimeRef & Readonly<{ session: SessionState }>;

/**
 * #5129: the live parent facts the attempt gates read from the session store. A parent that is
 * not the live session behind the request's binding resolves to no facts, so `device` is present
 * in every returned record.
 */
export type TestAttemptParentFacts = Readonly<{
  parentSession: string;
  claimOwnership: DeviceClaimSessionOwnership | undefined;
  lease: SessionState['lease'];
  device: DeviceInfo;
  appBundleId: SessionState['appBundleId'];
}>;

/**
 * Whether a session's `open` owns stopping the device it holds, and whether it must say why not.
 * The four answers are exclusive by type: an open either proved its boot, inferred one the platform
 * did not disprove, disproved the inference it started from, or has no claim at all. #4791: only
 * `proved` and `inferred` owe a stop, and `disproved` is the one close reports. The daemon's own
 * vocabulary: `resolveSessionBootOwnership` decides a member, `SessionStore.updateOpenDevice`
 * records it, and a plain `close` reads what was recorded.
 */
export type CloseBootOwnership = 'proved' | 'inferred' | 'disproved' | 'none';

/**
 * #4162: whether the recorded ownership owes close the device's stop — a proved or inferred boot.
 * One predicate for the store, the close teardown, and the launch cleanup, so a future ownership
 * member cannot make those lifecycle decisions drift.
 */
export function ownsBootStop(
  bootOwnership: CloseBootOwnership | undefined,
): bootOwnership is 'proved' | 'inferred' {
  return bootOwnership === 'proved' || bootOwnership === 'inferred';
}

/**
 * #4162/#4791: what the record holds after `SessionStore.updateOpenDevice` writes `bootOwnership`
 * for a device transition. `retained` is the recorded ownership of the same device — `undefined`
 * for a different device, which starts over. A proving write records itself; otherwise the same
 * device keeps its recorded member — a proof survives a disproving re-open, a disproof survives a
 * `none` re-open — and a different device takes the write's own answer or nothing.
 */
export function recordedBootOwnership(
  retained: Exclude<CloseBootOwnership, 'none'> | undefined,
  bootOwnership: CloseBootOwnership,
): Exclude<CloseBootOwnership, 'none'> | undefined {
  if (ownsBootStop(bootOwnership)) return bootOwnership;
  if (ownsBootStop(retained)) return retained;
  if (bootOwnership === 'disproved') return 'disproved';
  return retained;
}

export type SessionMetroRoutes = Readonly<{
  deviceId: string;
  activePort?: number;
  releases: ReadonlyMap<number, () => Promise<void>>;
  close(port?: number): Promise<void>;
}>;

export type SessionState = {
  metroForward?: SessionMetroRoutes;
  name: string;
  sessionScope?: SessionScope;
  readonly lease?: SessionLease;
  /**
   * #2833: the instant a command that attaches to this session last finished, which is what the
   * opt-in inactivity deadline for a claim-holding session is measured from. Absent until then, in
   * which case the session's own `createdAt` is the base — so the abandonment this exists for
   * (`open`, then silence) still expires on its own. Written only through `SessionStore
   * .noteSessionActivity`, under the session's execution lock. A session with a remote lease is
   * governed by that lease's own `expiresAt` instead and is never measured from this field.
   */
  lastActivityAtMs?: number;
  /**
   * #4237: a `close` ran its teardown but could not finish it (a failed platform close, cleanup, or
   * provider lease release), so it kept this session for a retried `close`. Until a successful reopen, such a session does not hold the
   * daemon open: idle reap may end the daemon, whose shutdown teardown retries the cleanup and leaves
   * a claim it still cannot confirm stale.
   */
  closeEffectsUnconfirmed?: true;
  /** Enforced host-global local-device claim owned by this session, if acquired. */
  deviceClaim?: DeviceClaimSessionOwnership;
  /**
   * #5129: this session's `open` borrowed its suite creator's parent claim instead of taking
   * one of its own. Set only by that borrowed-open decision at publish time and scoped to this
   * session's lifetime: a repeat open verifies the borrowed claim only when this is set, so a
   * claimless flow never infers a borrow.
   */
  borrowedAttemptParent?: true;
  device: DeviceInfo;
  /**
   * #4162/#4791: what this session's `open` owns stopping on the device it holds. A plain `close`
   * requests the implicit stop for a `proved` or `inferred` boot on local-family devices only,
   * through the normal claim-renewal and policy gates, and reports the kept-running device for a
   * `disproved` one. Absence is the stored no-ownership state — `'none'` is an open input that
   * records as absence. `resolveSessionBootOwnership` decides the member,
   * `SessionStore.updateOpenDevice` records it against the current device identity, and close
   * only reads it; changing device identity starts the record over.
   */
  bootOwnership?: Exclude<CloseBootOwnership, 'none'>;
  androidLaunchIdentity?: AndroidEmulatorLaunchIdentity;
  createdAt: number;
  surface?: SessionSurface;
  appBundleId?: string;
  appName?: string;
  /**
   * How `appBundleId` was bound. Absent: a targeted `open` launched or activated it. `attached`: a
   * snapshot-first capture proved the app already owned the screen and bound it without touching
   * it, so a bare `close` leaves it running. `url-lookup`: the app was never named, because no open of
   * the session named one and a URL or attach bound it; a later bare-URL open never confirms a
   * launch prompt for it, and a bare `close` terminates it. Every successful `open` replaces
   * `attached`, as it always has. An open that names an app clears the field. An open that names
   * none, such as a deep link or a bare relaunch, sets `url-lookup` unless an earlier open named the
   * session app.
   */
  appProvenance?: 'attached' | 'url-lookup';
  snapshot?: SnapshotState;
  /**
   * Monotonically increasing generation of the stored session snapshot (#1076
   * versioned refs). Incremented every time the stored tree is REPLACED — at
   * the `setSessionSnapshot` choke point and in the snapshot/diff command path
   * (`buildNextSnapshotSession`). Ref-issuing responses (snapshot command, find
   * ref outputs) report it once as the additive `refsGeneration` field;
   * consumers may pin refs as `@e12-s3` and get a precise staleness diagnostic
   * when the pinned generation no longer matches the stored tree. Plain number
   * with per-session lifetime — no persistence. The first bump of a lifetime
   * seeds at a random 6-digit base (`nextSnapshotGeneration`), so a pin from a
   * previous lifetime of a reopened same-named session collides only with
   * ~1e-6 probability instead of commonly: cross-lifetime protection is
   * probabilistic (seeded), NOT identity-based.
   */
  snapshotGeneration?: number;
  /**
   * One-shot latch: the full "overly complex or slow accessibility tree" warning has been
   * rendered to this session's client for the app currently under the XCTest-channel
   * penalty. Penalty-deferred verdicts (`reasonCode: 'deferred'`) suppress the repeated
   * warning in `renderSnapshotQualityWarnings`, but internal captures (selector
   * resolution, settle observation, system-modal probes) can arm the runner-side penalty
   * without any user-facing render — when the latch is not held, the first public
   * deferred verdict re-renders the warning once. Managed only through
   * `packages/daemon/src/sessions/snapshot-quality-latch.ts`: a genuine recovered render sets it, a healthy
   * public verdict clears it, and an app switch supersedes it.
   */
  recoveredSnapshotWarningLatch?: { appBundleId?: string };
  /** Source snapshot used to resolve repeated `snapshot -s @ref` after scoped output replaces refs. */
  snapshotScopeSource?: SnapshotState;
  /**
   * ADR 0014 ref frame, owned by `ref-frame.ts` by construction: read it through that module's
   * accessors. Undefined is the pristine frame.
   */
  refFrame?: RefFrame;
  /** Last broad snapshot safe for Android route-freshness comparisons after interactive snapshots. */
  lastComparisonSafeSnapshot?: SnapshotState;
  androidSnapshotFreshness?: SnapshotFreshnessWindow;
  /**
   * The one writer's view of `DeferredSurface`: what this session's last mutation left owed. One
   * field because one mutation leaves room for one of the two; the transitions are
   * `deferred-interaction-outcome.ts`'s (R7).
   */
  deferredSurface?: DeferredSurface;
  snapshotDiagnostics?: SnapshotDiagnosticsState;
  /** Remote traces accept request-scoped diagnostics instead of persistent runner streams. */
  trace?: {
    clientOutPath?: string;
    owner: ArtifactOwner;
    startedAt: number;
  } & (
    | { outPath: string; remoteCaptureOutputPath?: never }
    | { outPath?: never; remoteCaptureOutputPath: string }
  );
  /** Native profiling mechanics stay behind one exact-owner durable handle. */
  perfCapture?: {
    clientOutPath?: string;
    handle: PerfNativeCaptureLiveHandle;
    envelope: DurableResourceEnvelope<'perf-capture'>;
  };
  /** Last stopped CPU-profile coordinates retained for report in the same live session. */
  lastPerfProfile?: {
    profile: PerfProfileHandoff;
    owner: ArtifactOwner;
    /** A provider-recorded profile reports only through the runtime owner that recorded it. */
    providerRuntime?: Readonly<{
      device: DeviceInfo;
      owner: RuntimeOwnerRef;
      fence: ResourceOwnershipFence;
    }>;
  };
  /** Native sampler mechanics stay behind the adopted runtime handle. */
  audioProbe?: {
    handle: AudioProbeLiveHandle;
    envelope: DurableResourceEnvelope<'audio-probe'>;
  };
  /** Session was created by record start and should be released when recording stops. */
  recordOnlySession?: boolean;
  /**
   * The tagged script-publication aggregate (#1478 P4a): ordinary authoring (ADR 0016), the
   * ADR 0012 decision 6 repair transaction, and the shared output target with its per-target
   * force authorization, in one state machine. `undefined` means `NO_SCRIPT_PUBLICATION` —
   * mutate only through the daemon-private `ReplaySessionTransaction`/`SessionScriptPublication`
   * projections; ordinary readers use the read helpers in
   * `session-script-publication-state.ts`.
   */
  scriptPublication?: SessionScriptPublicationState;
  /**
   * ADR 0012 decision 6, R2/R3, extended per #1262: set whenever a
   * `record-and-heal` divergence's `resume` reports `allowed: true` — its
   * `from` (the failed step's index + 1) assumes the agent performs the
   * diverged step manually before continuing, and nothing else enforces
   * that. Position-independent for `record-and-heal` (mid-plan or the
   * plan's last step).
   *
   * Also set for `caution`/`manual`, whose OWN `resume.from` stays at the
   * failed step's index unchanged (never made illegal) — but ONLY when the
   * diverged step is the plan's LAST one: those hints have a legitimate
   * record-and-heal-SHAPED alternate repair targeting `failedIndex + 1`,
   * stamped by the `ReplayCoordinator`'s `stampCorrectiveWatermark`
   * (`session-replay-coordinator.ts`, #1478 P4b). A MID-PLAN `caution`/`manual`
   * `failedIndex + 1` was already unconditionally
   * legal (in range) and un-gated before #1262 — these hints never mandate a
   * corrective action the way `record-and-heal` does, so an agent may
   * legitimately skip the diverged step without repairing it — and stays
   * un-gated: this field is never set for a mid-plan `caution`/`manual`
   * divergence.
   *
   * A later `--from` request that matches `expectedFrom` while
   * `session.actions.length` is still exactly `actionsCountAtDivergence` (no
   * new action recorded since) is rejected — proof the corrective press
   * never happened, so the resume would silently skip the unrepaired step
   * instead of healing it. Overwritten by the next divergence (cleared to
   * `undefined` for any hint outside the eligible set or a mid-plan
   * `caution`/`manual` divergence),
   * and cleared once a `--from` request observes the action count having
   * grown, so it never fires against an unrelated later request.
   */
  pendingRecordAndHeal?: { expectedFrom: number; actionsCountAtDivergence: number };
  actions: SessionAction[];
  /**
   * #1398 (ADR 0017 session-scoped echo protection amendment): explicit,
   * ephemeral `literal -> ${VAR}` placeholder map, populated only from the
   * SAME pair `fill --record-as` (ADR 0017) already computes as each
   * parameterized fill records. Consulted by `recordActionEntry` so a LATER
   * recorded action's own result/target evidence never re-serializes an
   * app-rendered echo of an already-authored literal. In-memory only for
   * this session's lifetime: never read by the script writer, the event
   * log, or diagnostics, and dropped with the session. Owned by
   * `packages/daemon/src/core/session-action-recorder.ts`.
   */
  recordedFillLiterals?: Map<string, string>;
  /**
   * Neutral session-owned app-log resource. Durable coordinates are persisted
   * independently; the in-memory handle is never serialized or reconstructed
   * by SessionStore.
   */
  appLog?: {
    handle: AppLogLiveHandle;
    envelope: DurableResourceEnvelope<'app-log'>;
  };
  /** Native recording mechanics stay behind the adopted runtime handle. */
  screenRecording?: {
    handle: ScreenRecordingLiveHandle;
    envelope: DurableResourceEnvelope<'screen-recording'>;
  };
  appLogFailure?: AppLogFailure;
};

/**
 * Whether anything other than this session's own recording owns it: an app that an `open` or a
 * `trigger-app-event` published into the record, a capture it is still collecting, a host-global
 * claim it holds on a device, or a remote lease that governs its ownership instead.
 *
 * `SessionStore.retire` drops the record and runs no teardown, so retirement is a release only
 * while this is false. `record stop` asks it — the one command that may retire a session because
 * that session was its recording's owner — and derives the answer from the record rather than from
 * any caller having declared itself, so a resource-attaching path cannot forget to report itself.
 *
 * `screenRecording` is deliberately absent: the question is asked once the recording has settled.
 * `appLogFailure` is absent too: it records a start that attached nothing.
 */
export function sessionHasOwnersBeyondRecording(session: SessionState): boolean {
  return (
    session.appBundleId !== undefined ||
    session.deviceClaim !== undefined ||
    session.lease !== undefined ||
    session.appLog !== undefined ||
    session.audioProbe !== undefined ||
    session.perfCapture !== undefined ||
    session.trace !== undefined
  );
}
