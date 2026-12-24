import type { ExecutionPlan } from './execution-plan.ts';
import type { PreresolvedInteractionTarget } from '@agent-device/contracts/interaction';
import type { DeviceLease } from '@agent-device/contracts/device';
import type {
  ReplayDispatchOptions,
  ReplaySuiteRecordingArtifact,
} from '@agent-device/contracts/replay';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DeviceInfo, WebSessionIdentity } from '@agent-device/kernel/device';
import type { DaemonWireRequest } from '@agent-device/contracts/command';
import type { RequestDispatchLedger } from './request-dispatch-ledger.ts';
import type { SessionLifetimeRef } from './session-lifetime-ref.ts';
import type { EndedLeaseLedger } from './request-ended-leases.ts';
import type { ScriptDeliveryLedger } from './request-script-delivery-ledger.ts';
import type { LeaseClaims } from '@agent-device/contracts/lease-scope';
import type { BoundJournal } from '@agent-device/session-journal/session-event-log';
import type { DeviceClaimSessionOwnership } from '@agent-device/daemon-contracts/device-claims';

/**
 * The daemon's request vocabulary: the wire shape from `@agent-device/contracts/command`
 * (`DaemonWireRequest`) plus what only the daemon may see. A consumer that must stay free of live session state takes
 * `DaemonWireRequest` directly.
 */

/**
 * What only the daemon may see on a request: the replay dispatch options (declared once in
 * `@agent-device/contracts/replay`, so the port and the daemon cannot drift), plus the callbacks,
 * plan and lease the daemon composes for itself.
 */
type DaemonRequestInternal = ReplayDispatchOptions & {
  /**
   * What an `open` spent from its `--wait` budget while it waited for this device outside the
   * device execution lock. The refusal the open ends with has to say the budget was spent, and
   * only the daemon that spent it can know that; `internal` never crosses the transport, so no
   * client can claim a wait it did not perform.
   */
  openDeviceWait?: { waitedMs: number };
  /**
   * The web session this request runs in, derived once by the request scope from the name the
   * caller supplied. A nested batch or replay step carries it unchanged.
   */
  webSession?: WebSessionIdentity;
  publicNetworkOnly?: true;
  /**
   * The steps a batch still has ahead of this one. The open seam derives platform readiness
   * policy (runner demand) from it; the transport strips `internal`, so it never arrives from a
   * client.
   */
  executionPlan?: ExecutionPlan;
  /**
   * Request-owned capability used when a fresh replay discovers its device
   * only inside the first open. The router retains that device's execution
   * lock before dispatch and releases it after the outer replay finalizes.
   */
  retainDeviceExecutionLock?: (deviceId: string) => Promise<void>;
  admittedLease?: DeviceLease;
  sessionAuthorityActive?: () => boolean;
  snapshotObservation?: Readonly<{
    device: DeviceInfo;
    assertCurrent(): void;
    claimCoverage?: Readonly<{ session: string; ownership: DeviceClaimSessionOwnership }>;
  }>;
  onLifetimePublished?: (address: string, lifetime: object) => void;
  onSessionPublished?: (commitScript: (response: DaemonResponse) => DaemonResponse) => void;
  onJournalPublished?: (journal: BoundJournal) => void;
  readSessionEvents?: BoundJournal['read'];
  /**
   * Lease labels the caller sent that an intake adapter replaced or collapsed: the tenant that HTTP
   * attestation replaced, and an RPC alias that lost to its sibling. Admission compares them too.
   */
  displacedLeaseClaims?: LeaseClaims;
  /**
   * The caller named no session. Set by `resolveRequestSessionAtIntake`, because the defaulted name
   * cannot be told apart from a chosen one afterwards, and copied onto batch steps by
   * `session-batch`.
   */
  sessionOmitted?: true;
  /**
   * ADR 0014 / #1654: the complete ref/node/tree target a mutating `find`
   * resolved against its fresh capture. Its presence both marks the ref as
   * find-owned (so admission/staleness policy is skipped) and supplies the node
   * adopted by the interaction leaf. One payload keeps those decisions from
   * becoming independently representable. The leaf still crosses the
   * side-effect seam and expires the frame.
   */
  findResolvedTarget?: PreresolvedInteractionTarget;
  /**
   * The ledger a nested request records its mutations in, handed down by the request that
   * delegated it so those mutations count toward that request's disclosure too.
   */
  dispatchLedger?: RequestDispatchLedger;
  /**
   * The leases the outermost request and its nested requests ended. Only the request that created
   * it reports it, once, on its reply.
   */
  endedLeases?: EndedLeaseLedger;
  /** Verified recordings must outlive the suite result if request cleanup fails. */
  suiteRecordingOutputs?: Map<string, ReplaySuiteRecordingArtifact>;
  /**
   * The script-delivery effects the outermost request and its nested requests produced. Only the
   * request that created it reports them, once, as one receipt on its reply (#4595).
   */
  scriptDelivery?: ScriptDeliveryLedger;
  /** Authority minted only by the test suite for its own attempt-session cleanup. */
  cleanupIntent?: 'suite-owned-test-session';
  /**
   * #5129: the parent coverage the `test` suite creator stamped onto the nested dispatch of its
   * own attempt sessions — the parent session's ref, captured against the live session at suite
   * start. A claim gate borrows only the claim that the ref's session still holds for the
   * device, and re-verifies the ref is current at every gate, so a stale binding or a forged
   * name borrows nothing. `internal` never crosses the transport, so no caller supplies it.
   */
  testAttemptParent?: SessionLifetimeRef;
};

/**
 * The server-side request: `DaemonWireRequest` plus what only the daemon may see. `internal`
 * carries the admitted lease, the execution plan and request-owned callbacks — which is why this type stays in the
 * daemon and why the wire half is declared separately. Zones below it that only need to classify
 * a command take `contracts/dispatched-command.ts` instead.
 */
export type DaemonRequest = DaemonWireRequest & {
  internal?: DaemonRequestInternal;
};

export type DaemonInvokeFn = (req: DaemonRequest) => Promise<DaemonResponse>;
