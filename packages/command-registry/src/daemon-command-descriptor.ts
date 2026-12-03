import type { DeviceInventoryRequest } from '@agent-device/contracts/device';
import type { DispatchedCommand } from '@agent-device/contracts/command';
import type { RefFrameEffect } from '@agent-device/contracts/replay';

export type SessionCommandKind = 'inventory' | 'state' | 'observability' | 'publication' | 'replay';

/**
 * Routes a daemon command to its handler family. The handler table in
 * `request-handler-chain.ts` must cover every member (`satisfies Record<…>`).
 */
export type DaemonCommandRoute =
  | 'humanControl'
  | 'lease'
  | 'session'
  | 'snapshot'
  | 'reactNative'
  | 'recordTrace'
  | 'find'
  | 'interaction'
  | 'generic';

export type DaemonRefFrameEffect<TRequest = DispatchedCommand> =
  | RefFrameEffect
  | ((req: TRequest) => RefFrameEffect);

export type SessionlessLeaseAdmissionExemption =
  | Readonly<{ kind: 'unconditional' }>
  | Readonly<{ kind: 'provider-app-catalog'; provider: string }>
  // The request names a lease that ended, to read output that the lease left. Its handler checks
  // that lease id against the owner of the output.
  | Readonly<{ kind: 'ended-lease-output' }>;

/**
 * Daemon route + request-policy traits for one command. Generic over the request
 * the closure traits read so core can declare the shape in terms of
 * `DispatchedCommand` without importing the server-private `DaemonRequest`.
 */
export type DaemonCommandDescriptor<TRequest = DispatchedCommand> = {
  command: string;
  route: DaemonCommandRoute;
  sessionKind?: SessionCommandKind;
  refFrameEffect?: DaemonRefFrameEffect<TRequest>;
  sessionObservation?: (req: TRequest) => boolean;
  leaseAdmissionExempt?: boolean;
  /**
   * This command uses neither the lease nor the device of the session it resolves, so only a lease
   * it carries itself can make an unnamed request need a session. A command without it acts through
   * that session and stays refused.
   */
  ignoresSessionLease?: boolean;
  /** This request reads only session metadata or its own lease scope, never the session's device. */
  detachedFromSessionDevice?: (req: TRequest) => boolean;
  /**
   * packages/daemon/docs/remote-device-lease-contracts.md: this command may run under a `macos-app` lease, or on a daemon whose policy requires
   * one. A command without it is refused there, `leaseAdmissionExempt` or not, so a command
   * added later stays out until it opts in.
   */
  appLease?: 'allowed';
  sessionExecutionLockExempt?: boolean;
  selectorValidationExempt?: boolean;
  androidAvdSelection?: DeviceInventoryRequest['androidAvdSelection'];
  replayScopedAction?: boolean;
  allowInvalidRecording?: boolean;
  /**
   * #1478: this command's REQUEST may carry `flags.saveScript` to arm session
   * script publication. Only the released flag owners (`open`, `close`,
   * `replay` — the commands whose CLI grammar declares `--save-script`) set
   * this; every other command's raw request is rejected at the daemon request
   * seam by `saveScriptFlagResponse`, so a recordable command such
   * as `record` or `trace` cannot arm publication over the wire.
   */
  saveScriptFlagOwner?: boolean;
  lockPolicySelectorOverride?: boolean;
  androidBlockingDialogGuard?: boolean;
  preferExplicitDeviceOverExistingSession?: boolean;
  allowSessionlessDefaultDevice?: (req: TRequest) => boolean;
  skipSessionlessProviderDevice?: (req: TRequest) => boolean;
  sessionlessLeaseAdmissionExemption?: (
    req: TRequest,
  ) => SessionlessLeaseAdmissionExemption | undefined;
};
