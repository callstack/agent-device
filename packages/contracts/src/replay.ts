import type { DaemonError, ReasonTable } from '@agent-device/kernel/errors';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { Rect } from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import type { GestureExecutionProfile } from './gesture-plan-types.ts';
import type { SessionScope } from './session-scope.ts';
import type { SnapshotDiagnosticsSummary } from './snapshot-diagnostics.ts';
import type {
  LocalIdentity,
  NodeStructuralDenotation,
  TargetAncestryEntry,
  TargetAnnotationV1,
} from './target-annotation.ts';
import { WAIT_REASONS } from './wait.ts';

/**
 * The verified-member denotation carried on the pre-action guard
 * (`DaemonRequest.internal.replayTargetGuard`): its normalized local identity
 * PLUS the structural discriminator path 6 used to isolate it among same
 * local-identity duplicates. Comparing local identity alone would let a
 * different duplicate (identical id/role/label) pass the guard — the exact
 * verified-but-taps-different-node mis-binding step 4 exists to prevent.
 * Lives in contracts so daemon and command layers can share the guard
 * without depending on the annotation codec package.
 */
export type ReplayTargetGuardDenotation = {
  identity: LocalIdentity;
  structural: NodeStructuralDenotation;
};

/** Why a replay step refuses to act on the node dispatch resolved for it. */
const REPLAY_TARGET_GUARD_REASONS = {
  /**
   * `details.reason` marker on the pre-action refusal thrown by dispatch's
   * post-resolution guard (`assertExpectedResolvedTarget`,
   * `packages/command-runtime/src/commands/interaction/runtime/replay-target-guard.ts`), detected by the replay
   * step loop to convert the refusal into an identity-mismatch target-binding
   * divergence.
   */
  // Dispatch resolved a different node than the replay plan verified for this step.
  mismatch: { reason: 'replay_target_guard_mismatch' },
} as const satisfies ReasonTable<'replay'>;

export const REPLAY_TARGET_GUARD_MISMATCH_REASON = REPLAY_TARGET_GUARD_REASONS.mismatch.reason;

/**
 * #1349: `details.reason` marker on the timeout refusal `wait` throws when
 * candidates matching the recorded selector appeared during polling but none
 * ever carried the recorded landmark identity (local identity + leaf-anchored
 * ancestry prefix). The replay step loop converts it into an
 * identity-mismatch target-binding divergence; the wait never reports
 * success.
 */
export const WAIT_LANDMARK_MISMATCH_REASON = WAIT_REASONS.landmarkIdentityMismatch.reason;

/**
 * The compact evidence `wait` retains from its LAST poll whose capture
 * matched the recorded selector: the domain size and the first match's
 * identity/ancestry, enough for the daemon to build the divergence's
 * `targetBinding` payload without shipping node trees through error details.
 */
export type WaitLandmarkMismatchEvidence = {
  matchCount: number;
  observed: LocalIdentity;
  observedAncestry: TargetAncestryEntry[];
};

export type ReplayCommandResult = {
  replayed: number;
  healed: number;
  session: string;
  /**
   * True iff `session` still exists in the daemon's session store when the
   * response is built. This remains true when replay suppresses an authored
   * terminal `close` for an explicit live-session handoff. The client uses
   * this, not script parsing, to decide whether an owned one-shot daemon must
   * stay alive so the caller can keep addressing this session.
   */
  sessionActive: boolean;
  artifactPaths: string[];
  warnings?: string[];
  snapshotDiagnostics?: SnapshotDiagnosticsSummary;
  message: string;
};

export type ReplaySuiteTestSkipReason = 'skipped-by-filter';

export type ReplaySuiteAttemptFailure = {
  attempt: number;
  message: string;
  durationMs?: number;
};

export type ReplaySuiteTestPassed = {
  file: string;
  title?: string;
  session: string;
  status: 'passed';
  durationMs: number;
  finalAttemptDurationMs?: number;
  attempts: number;
  artifactsDir?: string;
  replayed: number;
  healed: number;
  warnings?: string[];
  attemptFailures?: ReplaySuiteAttemptFailure[];
  shardIndex?: number;
  shardCount?: number;
  deviceId?: string;
  deviceName?: string;
  snapshotDiagnostics?: SnapshotDiagnosticsSummary;
};

export type ReplaySuiteTestFailed = {
  file: string;
  title?: string;
  session: string;
  status: 'failed';
  durationMs: number;
  attempts: number;
  artifactsDir?: string;
  error: DaemonError;
  /** Warnings accumulated before the failing step (skipped `optional` steps, capture degradations). */
  warnings?: string[];
  /** Present when the owning runtime classified the failure as device/runner infrastructure. */
  infrastructure?: true;
  shardIndex?: number;
  shardCount?: number;
  deviceId?: string;
  deviceName?: string;
  snapshotDiagnostics?: SnapshotDiagnosticsSummary;
};

export type ReplaySuiteTestSkipped = {
  file: string;
  title?: string;
  status: 'skipped';
  durationMs: 0;
  reason: ReplaySuiteTestSkipReason;
  message: string;
};

export type ReplaySuiteTestResult =
  | ReplaySuiteTestPassed
  | ReplaySuiteTestFailed
  | ReplaySuiteTestSkipped;

export type ReplaySuiteRecordingArtifact = Readonly<{
  session: string;
  path?: string;
  fileName?: string;
  artifactId?: string;
}>;

type ReplaySuiteRecordingArtifacts = {
  recordingArtifacts?: readonly ReplaySuiteRecordingArtifact[];
};

export type ReplaySuiteResult = ReplaySuiteRecordingArtifacts & {
  total: number;
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
  notRun: number;
  durationMs: number;
  failures: ReplaySuiteTestFailed[];
  tests: ReplaySuiteTestResult[];
  /**
   * Parent of the test artifact directories. A remote run reports the caller's local path after
   * transfer. Absent if no attempt ran.
   */
  artifactsDir?: string;
  snapshotDiagnostics?: SnapshotDiagnosticsSummary;
};

/**
 * The caller sends the text of every required script, keyed by absolute path in `files`. The entry
 * path is always a key and identifies the script in diagnostics. Include the native `.ad` file or
 * the Maestro entry and all nested `runFlow` files. The daemon reads the supplied text without
 * opening caller paths.
 */
export type ReplayScriptSourceBundle = Readonly<{
  entry: string;
  files: Readonly<Record<string, string>>;
}>;

declare const REPLAY_OBSERVATION_EVIDENCE: unique symbol;

/**
 * Opaque capture lineage a replay engine may carry as data but cannot use to publish refs.
 * Only the daemon-owned finalizer behind {@link ReplayObservationAuthority} can resolve it.
 */
export type ReplayObservationEvidence = {
  readonly [REPLAY_OBSERVATION_EVIDENCE]: true;
};

export type ReplayObservationCapture = Readonly<{
  evidence: ReplayObservationEvidence;
  refsGeneration: number;
}>;

export type ReplayRefPublicationProjection = Readonly<{
  refsGeneration: number | undefined;
  refs: readonly string[];
}>;

export type ReplayRefPublicationResult =
  | Readonly<{ published: true; refsGeneration: number; refCount: number }>
  | Readonly<{
      published: false;
      reason: 'empty' | 'cancelled' | 'stale-capture' | 'invalid-projection';
    }>;

/**
 * The daemon-owned authority a replay run uses to record an operational capture and, once its
 * own projection is exact, to activate exactly the refs that projection exposed. The capability is
 * already bound to one admitted session: a holder cannot name or reacquire another one.
 */
export type ReplayObservationAuthority = Readonly<{
  store(snapshot: SnapshotState): ReplayObservationCapture;
  finalize(
    evidence: ReplayObservationEvidence,
    projection: ReplayRefPublicationProjection,
  ): ReplayRefPublicationResult;
}>;

/**
 * Binds that authority for one request scope. A replay run receives the binder, never the
 * session-store pair the binding is drawn from.
 */
export type ReplayObservationAuthorityBinder = (signal?: AbortSignal) => ReplayObservationAuthority;

/** Runs before an `open` dispatches; a failure response aborts the dispatch with it. */
export type ReplayOpenLifecycle = Readonly<{
  beforeDispatch: () => Promise<DaemonResponse | undefined>;
}>;

/**
 * What a replay-issued dispatch asks the daemon to honor beyond the wire request. Declared once:
 * the daemon's request-private half extends this shape, and the replay port emits it, so a key
 * renamed on one side fails to compile on the other instead of being silently ignored.
 */
export type ReplayDispatchOptions = Readonly<{
  /**
   * PROVENANCE, set by the replay runtime on every action it dispatches from a replay plan,
   * annotated or not. It marks the action as AUTHORED (it came from the `.ad` under repair) rather
   * than typed out-of-band by the agent mid-repair. The repair-segment exclusion keys off its
   * ABSENCE: an authored `get`/`is`/`find`/`snapshot` step must survive into its own healed script,
   * while an interactive diagnostic read used only to LOCATE the repair target must not.
   * Trustworthy because the private half is daemon-only: the transport never copies it off the
   * wire, so no client can spoof authored provenance.
   */
  replayPlanStep?: boolean;
  /**
   * Implicit caller scope resolved before a nested dispatch replaces the public session name with
   * its effective scoped key.
   */
  resolvedSessionScope?: SessionScope;
  /**
   * Set only by the replay loop after target verification. Dispatch refuses a target whose
   * normalized identity, document order, or sibling ordinal differs from the verified target.
   */
  replayTargetGuard?: ReplayTargetGuardDenotation;
  /** Dual-endpoint counterpart of `replayTargetGuard` for target-authored drag. */
  replayTargetGuards?: Readonly<{
    source: ReplayTargetGuardDenotation;
    destination: ReplayTargetGuardDenotation;
  }>;
  /**
   * Set only by the replay loop for an annotated selector `wait`. The match must have the
   * recorded `target-v1` identity. Timing out after rejecting candidates reports
   * `WAIT_LANDMARK_MISMATCH_REASON` as an identity mismatch.
   */
  replayLandmarkGuard?: TargetAnnotationV1;
  /** Maestro carries the resolved plan hints even when this open inherited its session route. */
  inheritedOpenRuntime?: true;
  openLifecycle?: ReplayOpenLifecycle;
  /** Terminate the targeted app without ending the owning daemon session. */
  closeAppOnly?: boolean;
  /** With `closeAppOnly`: system-initiated process death (Maestro `killApp`) instead of a close. */
  killApp?: boolean;
  /**
   * Daemon-composed hierarchy capture used as operational evidence only. It must not issue or
   * replace client ref authority.
   */
  observationOnly?: true;
  /** Provider-owned viewport already resolved while normalizing a nested gesture command. */
  gestureViewport?: Rect;
  /** Maestro-compat execution profile for timed coordinate swipes projected to `gesture pan`. */
  gestureExecutionProfile?: GestureExecutionProfile;
  /**
   * Maestro `setPermissions` app targeting. The `settings permission`
   * positionals carry no app slot, so the Maestro adapter threads an explicit
   * appId here; the settings handler prefers it over the session app.
   */
  settingsAppBundleId?: string;
}>;
