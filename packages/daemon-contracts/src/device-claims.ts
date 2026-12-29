import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EnvMap } from '@agent-device/kernel/source-value';
import {
  deviceIdentity,
  isApplePlatform,
  canHostScopedDevices,
  hostDeviceIdOf,
  isHostScopedDeviceOf,
  resolveDeviceAppleOs,
  type DeviceIdentity,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import type { DeviceBootObservationService } from '@agent-device/contracts/device-boot';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { ownerIdentityMatches, readCurrentOwnerIdentity } from '@agent-device/host-kit/process';

import {
  classifyDeviceClaimEntries,
  classifyDeviceClaimEntry,
  deviceClaimOwnerCannotRelease,
  deviceClaimRefusalReason,
  inspectDeviceClaimFile,
  inspectDeviceClaimsAsync,
  readDeviceClaimEntries,
  readDeviceClaimEntry,
  type DeviceClaimClassification,
  type DeviceClaimSelectors,
  type InspectedDeviceClaim,
  type StatusOwnerObservation,
} from './device-claim-inspection.ts';
import type { TakenOverDeviceClaim } from './device-claim-reboot.ts';
import { resolveDeviceClaimRoot } from '@agent-device/host-kit/path-resolution';
import { canonicalLocalDeviceKey, resolveDeviceClaimPath } from './device-claim-paths.ts';
import {
  DEVICE_CLAIM_SCHEMA_VERSION,
  isAbandonedDeviceClaim,
  ownershipFromClaim,
  transientDeviceClaimSession,
  type DeviceClaim,
  type DeviceClaimSessionOwnership,
} from './device-claim-record.ts';
import {
  isAbandonedClaimOfThisDaemon,
  isClaimOwnedByThisDaemon,
  inspectExistingClaimSettlement,
  resolveExistingClaim,
  settleVerifiedOrphanedClaim,
  type DeviceClaimAcquirerKind,
  type DeviceClaimReconciler,
  type InspectedClaimSettlement,
} from './device-claim-settlement.ts';
import { withDeviceClaimLock, writeDeviceClaim } from './device-claim-store.ts';

export {
  canonicalLocalDeviceKey,
  claimFileNameMatchesDeviceSelector,
} from './device-claim-paths.ts';
export { withDeviceClaimLockHeld } from './device-claim-store.ts';
export {
  INCONSISTENT_DEVICE_CLAIM_RECOVERY_NOTE,
  abandonedDeviceClaimReleaseCommand,
  deviceClaimOwnerCannotRelease,
  deviceClaimRefusalReason,
  deviceClaimRequiresStaleInspection,
  inspectDeviceClaims,
  inspectDeviceStatus,
  inspectDeviceClaimsAsync,
} from './device-claim-inspection.ts';
export type {
  DeviceClaimClassification,
  DeviceClaimRefusalReason,
  DeviceClaimSelectors,
  InspectedDeviceClaim,
} from './device-claim-inspection.ts';
export { ownershipFromClaim } from './device-claim-record.ts';
export type { DeviceClaim } from './device-claim-record.ts';
export type { TakenOverDeviceClaim } from './device-claim-reboot.ts';
export type { DeviceClaimReconciler } from './device-claim-settlement.ts';
export type { DeviceClaimSessionOwnership } from './device-claim-record.ts';

export type DeviceClaimAcquireResult =
  | {
      status: 'acquired';
      ownership: DeviceClaimSessionOwnership;
      /** The stale foreign claim this acquisition replaced, when there was one. */
      tookOver?: TakenOverDeviceClaim;
    }
  | { status: 'conflict'; conflict: InspectedDeviceClaim };

/**
 * A `transient-exclusive` command may find the device already claimed by this daemon.
 * Only an open session's own claim, taken from the request's workspace, carries the exclusion
 * the command needs, so that one adds none of its own. Any other claim — another session's, or
 * any command-scoped claim this daemon holds in flight — is a foreign live owner (#3345):
 * sessions of one daemon are separate owners of a device.
 */
export type TransientDeviceClaimResult =
  | DeviceClaimAcquireResult
  | { status: 'covered-by-owned-claim' };

export type ClaimAcquisitionInspectionParams = {
  device: DeviceInfo;
  command: string;
  session: string;
  workspace: string;
  stateDir: string;
  env: EnvMap;
  coveredClaimIsOwnedByRequest: (claim: DeviceClaim) => boolean;
  observeDeviceBoot?: DeviceBootObservationService;
  /**
   * #5129: the verified parent coverage a `test` attempt's bounded preflight inspects under. The
   * attempt's own claim is covered by `session`; this lets the parent's claim cover too, but only
   * when the record matches the parent's live ownership at check time. Absent for ordinary and
   * observation callers.
   */
  attemptParent?: AttemptParentCoverage;
};

/**
 * #5129: the verified parent coverage of a `test` attempt. `resolveOwnership` resolves the live
 * parent's current ownership when the coverage check runs — under the claim lock — so a parent
 * that retired or re-acquired while the request is in flight cannot authorize coverage from a
 * snapshot taken earlier.
 */
export type AttemptParentCoverage = Readonly<{
  parentSession: string;
  resolveOwnership: () => DeviceClaimSessionOwnership | undefined;
}>;

async function inspectTransientExactClaim(
  params: ClaimAcquisitionInspectionParams,
  deviceKey: string,
  owner: ReturnType<typeof readCurrentOwnerIdentity>,
): Promise<InspectedClaimSettlement | undefined> {
  const local = await decideTransientLocalClaim(
    resolveDeviceClaimPath(deviceKey, params.env),
    { ...params, coveredBySessions: [params.session] },
    owner,
  );
  return local?.status === 'covered' ? { status: 'held', claim: local.claim } : local;
}

async function inspectExactClaimSettlement(
  params: ClaimAcquisitionInspectionParams,
  device: DeviceInfo,
  deviceKey: string,
  owner: ReturnType<typeof readCurrentOwnerIdentity>,
  allowTransientCoverage = true,
  observationFor?: StatusOwnerObservation,
): Promise<InspectedClaimSettlement> {
  const transient = params.command !== 'open';
  if (transient && allowTransientCoverage) {
    const local = await inspectTransientExactClaim(params, deviceKey, owner);
    if (local) return local;
  }
  const acquirer = {
    ...params,
    session: transient ? transientDeviceClaimSession(params.command) : params.session,
    claimOwnerKind: transient ? ('transient-command' as const) : ('open-session' as const),
    ...(transient ? { transientCommand: params.command, observeDeviceBoot: undefined } : {}),
  };
  return await inspectExistingClaimSettlement(
    { ...acquirer, device, deviceKey, owner },
    observationFor,
  );
}

async function inspectOverlappingHostScopedClaims(
  params: ClaimAcquisitionInspectionParams,
  identity: DeviceIdentity,
  owner: ReturnType<typeof readCurrentOwnerIdentity>,
): Promise<InspectedClaimSettlement[]> {
  const overlapping = readDeviceClaimEntries({}, params.env).filter(
    ({ fileName, claim }) =>
      !claim ||
      (isClaimOfHostScopedDevice(identity, claim) &&
        isCanonicalClaimFile(fileName, claim.deviceKey, params.env)),
  );
  return await judgeOverlappingHostScopedClaims(overlapping, params.stateDir, owner);
}

/** An acquisition reads a decoded claim only from the file its device key names. */
function isCanonicalClaimFile(fileName: string, deviceKey: string, env: EnvMap): boolean {
  return path.basename(resolveDeviceClaimPath(deviceKey, env)) === fileName;
}

/** The host a host-scoped device (ADR 0035) belongs to, or `undefined` for a host itself. */
function hostIdOfScopedDevice(device: Pick<DeviceInfo, 'id'>): string | undefined {
  const hostId = hostDeviceIdOf(device.id);
  return hostId === device.id ? undefined : hostId;
}

/** Whether `claim` holds a host-scoped device (an app or a web session) of the host `identity`. */
export function isClaimOfHostScopedDevice(identity: DeviceIdentity, claim: DeviceClaim): boolean {
  return (
    claim.device.family === identity.family &&
    claim.device.appleOs === identity.appleOs &&
    isHostScopedDeviceOf(identity.id, claim.device.id)
  );
}

/** Inspect every claim an acquisition could settle, without taking its locks or changing a claim. */
export async function inspectDeviceClaimAcquisition(
  params: ClaimAcquisitionInspectionParams,
  observationFor?: StatusOwnerObservation,
): Promise<InspectedClaimSettlement[]> {
  const identity = deviceClaimIdentity(params.device);
  const deviceKey = canonicalLocalDeviceKey(identity);
  const owner = readCurrentOwnerIdentity();
  const hostDeviceId = hostIdOfScopedDevice(params.device);
  if (
    params.command !== 'open' &&
    hostDeviceId === undefined &&
    canHostScopedDevices(params.device)
  ) {
    const local = await inspectTransientExactClaim(params, deviceKey, owner);
    if (local) return [local];
  }
  const settlements: InspectedClaimSettlement[] = [];
  if (hostDeviceId !== undefined) {
    const host: DeviceInfo = { ...params.device, id: hostDeviceId, hostApp: undefined };
    const hostKey = canonicalLocalDeviceKey(deviceClaimIdentity(host));
    const hostSettlement = await inspectExactClaimSettlement(params, host, hostKey, owner, false);
    if (hostSettlement.status === 'held') {
      const held = await inspectDeviceClaimFile(resolveDeviceClaimPath(hostKey, params.env));
      if (held) settlements.push({ status: 'conflict', conflict: held });
    } else {
      settlements.push(hostSettlement);
    }
  } else if (canHostScopedDevices(params.device)) {
    settlements.push(...(await inspectOverlappingHostScopedClaims(params, identity, owner)));
  }
  settlements.push(
    await inspectExactClaimSettlement(
      params,
      params.device,
      deviceKey,
      owner,
      true,
      observationFor,
    ),
  );
  return settlements;
}

export async function acquireDeviceClaim(params: {
  device: DeviceInfo;
  session: string;
  workspace: string;
  stateDir: string;
  unleasedLocal?: boolean;
  env: EnvMap;
  reconcileOrphanedDeviceClaim: DeviceClaimReconciler;
  /**
   * Asks the device whether it rebooted after a foreign claim was taken, which is the only proof
   * that outlives a live owner. Callers that have no answer to give omit it and keep the conflict.
   */
  observeDeviceBoot?: DeviceBootObservationService;
}): Promise<DeviceClaimAcquireResult> {
  const identity = deviceClaimIdentity(params.device);
  const deviceKey = canonicalLocalDeviceKey(identity);
  return await withAcquisitionLocks(
    { ...params, claimOwnerKind: 'open-session' },
    deviceKey,
    async () => await claimHeldDevice({ ...params, deviceKey, identity }),
  );
}

/**
 * Runs an acquisition under its claim lock. A host-scoped device acquisition (an app or a web
 * session) first takes its host key's lock, so a host claim and a claim of its devices are never
 * written past each other (ADR 0035): a live host claim refuses it, and a host claim it supersedes
 * is removed once its own is written.
 */
async function withAcquisitionLocks<Result extends TransientDeviceClaimResult>(
  params: {
    device: DeviceInfo;
    session: string;
    workspace: string;
    stateDir: string;
    env: EnvMap;
    claimOwnerKind: DeviceClaimAcquirerKind;
    transientCommand?: string;
    reconcileOrphanedDeviceClaim: DeviceClaimReconciler;
    observeDeviceBoot?: DeviceBootObservationService;
  },
  deviceKey: string,
  acquire: () => Promise<Result>,
): Promise<Result | DeviceClaimAcquireResult> {
  const hostDeviceId = hostIdOfScopedDevice(params.device);
  if (hostDeviceId === undefined) return await withDeviceClaimLock(deviceKey, params.env, acquire);
  const host: DeviceInfo = { ...params.device, id: hostDeviceId, hostApp: undefined };
  const hostKey = canonicalLocalDeviceKey(deviceClaimIdentity(host));
  return await withDeviceClaimLock(hostKey, params.env, async () => {
    const hostClaim = await resolveExistingClaim({
      ...params,
      device: host,
      deviceKey: hostKey,
      owner: readCurrentOwnerIdentity(),
    });
    if (hostClaim.status === 'conflict') return hostClaim;
    if (hostClaim.status === 'held') {
      const held = await inspectDeviceClaimFile(resolveDeviceClaimPath(hostKey, params.env));
      if (held) return { status: 'conflict', conflict: held };
    }
    const acquired = await withDeviceClaimLock(deviceKey, params.env, acquire);
    if (acquired.status !== 'acquired') return acquired;
    removeSupersededDeviceClaim(hostKey, params.env);
    const tookOver =
      acquired.tookOver ?? (hostClaim.status === 'available' ? hostClaim.tookOver : undefined);
    return tookOver ? { ...acquired, tookOver } : acquired;
  });
}

function removeSupersededDeviceClaim(deviceKey: string, env: EnvMap): void {
  try {
    fs.unlinkSync(resolveDeviceClaimPath(deviceKey, env));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * #1320 `transient-exclusive`: exclusive ownership for the duration of one
 * sessionless device mutation. Identical to a session claim except that the claim
 * of the session this command runs in covers the command instead of colliding with
 * it — the claim file itself, not the in-memory session table, is the authority for
 * that, so a claim acquired earlier in the same request (`open`'s, for instance) can
 * never lock the session out of its own device. A claim this daemon holds for a
 * *different* session collides, because #3345 established that one daemon serving
 * several worktrees does not make those worktrees one owner. An abandoned claim holds
 * nothing, so it is superseded into this command's own transient claim instead.
 *
 * Coverage proves ownership the way {@link acquireDeviceClaim} does: the covered claim
 * must have been recorded by this request's workspace, not merely carry the same session
 * string. Session addresses are copyable — `device status` prints them and refusal
 * details carry them — so without that, a caller in another workspace could paste the
 * owner's address into `--session` and pass as the owner.
 */
export async function acquireTransientDeviceClaim(params: {
  device: DeviceInfo;
  command: string;
  /**
   * The sessions whose own claim covers this command, starting with the session the command
   * runs in. Unlike {@link acquireDeviceClaim}, this is not the session the record gets: a
   * command-scoped claim stays attributable to the command that took it.
   */
  coveredBySessions: readonly string[];
  /**
   * Whether the live claim under {@link coveredBySessions} was taken by this request's
   * workspace rather than merely recorded under the same session string. Session
   * addresses are copyable (#3345), so session equality alone lets a caller that
   * pasted another workspace's address act as that workspace's owner. Only an
   * `open-session` claim is ever a candidate: the record's `claimOwnerKind`, not its
   * label, decides whether it can cover anything.
   */
  coveredClaimIsOwnedByRequest: (claim: DeviceClaim) => boolean;
  workspace: string;
  stateDir: string;
  unleasedLocal?: boolean;
  env: EnvMap;
  reconcileOrphanedDeviceClaim: DeviceClaimReconciler;
}): Promise<TransientDeviceClaimResult> {
  const identity = deviceClaimIdentity(params.device);
  const deviceKey = canonicalLocalDeviceKey(identity);
  const session = transientDeviceClaimSession(params.command);
  const lockParams = {
    ...params,
    session,
    claimOwnerKind: 'transient-command' as const,
    transientCommand: params.command,
  };
  return await withAcquisitionLocks(lockParams, deviceKey, async () => {
    const local = await decideTransientLocalClaim(
      resolveDeviceClaimPath(deviceKey, params.env),
      params,
      readCurrentOwnerIdentity(),
    );
    if (local?.status === 'covered') return { status: 'covered-by-owned-claim' };
    if (local) return local;
    return await claimHeldDevice({
      device: params.device,
      deviceKey,
      identity,
      session,
      transientCommand: params.command,
      unleasedLocal: params.unleasedLocal,
      workspace: params.workspace,
      stateDir: params.stateDir,
      env: params.env,
      reconcileOrphanedDeviceClaim: params.reconcileOrphanedDeviceClaim,
    });
  });
}

/**
 * The live `open-session` claim a caller may run under without taking one of its own (#5129): the
 * record for this device must be recorded under the captured parent session address and be exactly
 * the ownership the live parent session holds ({@link claimMatchesOwnership} on deviceKey, token,
 * pid, and start), not abandoned, and accepted by the caller's scope check. A borrow reads the
 * record; it never writes, so a borrower never holds a release token and cannot end the claim it
 * runs under.
 */
export function findCoveringOpenSessionClaim(params: {
  device: DeviceInfo;
  parentSession: string;
  parentOwnership: DeviceClaimSessionOwnership;
  coveredClaimIsOwnedByRequest: (claim: DeviceClaim) => boolean;
  env: EnvMap;
}): DeviceClaim | undefined {
  const deviceKey = canonicalLocalDeviceKey(deviceClaimIdentity(params.device));
  const claim = readDeviceClaimEntry(resolveDeviceClaimPath(deviceKey, params.env))?.claim;
  if (
    !claim ||
    claim.claimOwnerKind !== 'open-session' ||
    claim.session !== params.parentSession ||
    isAbandonedDeviceClaim(claim) ||
    !claimMatchesOwnership(claim, params.parentOwnership)
  ) {
    return undefined;
  }
  return params.coveredClaimIsOwnedByRequest(claim) ? claim : undefined;
}

/**
 * What a claim of this daemon means for a transient command, or `undefined` when settlement has to
 * decide. The record alone proves coverage; only a refusal asks the host about the owner.
 */
async function decideTransientLocalClaim(
  claimPath: string,
  params: {
    coveredBySessions: readonly string[];
    coveredClaimIsOwnedByRequest: (claim: DeviceClaim) => boolean;
    stateDir: string;
    attemptParent?: AttemptParentCoverage;
  },
  owner: ReturnType<typeof readCurrentOwnerIdentity>,
): Promise<
  | { status: 'covered'; claim: DeviceClaim }
  | { status: 'conflict'; conflict: InspectedDeviceClaim }
  | undefined
> {
  const existing = readDeviceClaimEntry(claimPath);
  const claim = existing?.claim;
  if (
    !claim ||
    isAbandonedDeviceClaim(claim) ||
    !isClaimOwnedByThisDaemon(claim, params.stateDir, owner)
  ) {
    return undefined;
  }
  if (claim.claimOwnerKind === 'open-session') {
    if (
      params.coveredBySessions.includes(claim.session) &&
      params.coveredClaimIsOwnedByRequest(claim)
    ) {
      return { status: 'covered', claim };
    }
    // #5129: a test attempt's bounded preflight covers its verified parent's claim with the
    // parent's live ownership resolved at this check, so inspection and acquisition agree.
    if (
      params.attemptParent !== undefined &&
      claim.session === params.attemptParent.parentSession
    ) {
      const liveOwnership = params.attemptParent.resolveOwnership();
      if (
        liveOwnership !== undefined &&
        claimMatchesOwnership(claim, liveOwnership) &&
        params.coveredClaimIsOwnedByRequest(claim)
      ) {
        return { status: 'covered', claim };
      }
    }
    return undefined;
  }
  return { status: 'conflict', conflict: (await classifyDeviceClaimEntry(existing))! };
}

/** Acquisition body shared by session and transient claims; the caller holds the claim lock. */
async function claimHeldDevice(params: {
  device: DeviceInfo;
  deviceKey: string;
  identity: DeviceIdentity;
  session: string;
  /** The command a `transient-exclusive` acquisition scopes its claim to; absent for sessions. */
  transientCommand?: string;
  workspace: string;
  stateDir: string;
  unleasedLocal?: boolean;
  env: EnvMap;
  reconcileOrphanedDeviceClaim: DeviceClaimReconciler;
  observeDeviceBoot?: DeviceBootObservationService;
}): Promise<DeviceClaimAcquireResult> {
  const { deviceKey, identity } = params;
  const owner = readCurrentOwnerIdentity();
  const claimOwnerKind: DeviceClaimAcquirerKind =
    params.transientCommand === undefined ? 'open-session' : 'transient-command';
  let supersededScopedClaims: string[] = [];
  if (hostIdOfScopedDevice(params.device) === undefined && canHostScopedDevices(params.device)) {
    const scoped = await settleHostScopedDeviceClaims(identity, params);
    if (scoped.conflict) return { status: 'conflict', conflict: scoped.conflict };
    supersededScopedClaims = scoped.abandoned;
  }
  const existing = await resolveExistingClaim({
    ...params,
    owner,
    claimOwnerKind,
  });
  if (existing.status === 'conflict') return existing;
  if (existing.status === 'held') {
    await removeSupersededScopedClaims(supersededScopedClaims, params.env);
    return { status: 'acquired', ownership: existing.ownership };
  }
  const now = Date.now();
  const claim: DeviceClaim = {
    schemaVersion: DEVICE_CLAIM_SCHEMA_VERSION,
    deviceKey,
    device: {
      ...identity,
      name: params.device.name,
    },
    session: params.session,
    workspace: params.workspace,
    stateDir: params.stateDir,
    ownerPid: owner.pid,
    ownerStartTime: owner.startTime,
    ownerToken: crypto.randomUUID(),
    createdAtMs: now,
    updatedAtMs: now,
    claimOwnerKind,
    ...(params.unleasedLocal ? { unleasedLocal: true } : {}),
    ...(params.transientCommand === undefined ? {} : { transientCommand: params.transientCommand }),
  };
  writeDeviceClaim(claim, params.env);
  await removeSupersededScopedClaims(supersededScopedClaims, params.env);
  return {
    status: 'acquired',
    ownership: ownershipFromClaim(claim),
    ...(existing.tookOver ? { tookOver: existing.tookOver } : {}),
  };
}

/**
 * A host acquisition settles the claims of its host-scoped devices first: reconciled when their
 * owner is dead or this daemon abandoned them, a conflict otherwise. An unreadable claim file
 * refuses too, because nothing proves it is not one of them.
 */
async function settleHostScopedDeviceClaims(
  identity: DeviceIdentity,
  params: { stateDir: string; env: EnvMap; reconcileOrphanedDeviceClaim: DeviceClaimReconciler },
): Promise<{ abandoned: string[]; conflict?: InspectedDeviceClaim }> {
  const abandoned: string[] = [];
  for (const entry of readDeviceClaimEntries({}, params.env)) {
    const scanned = entry.claim;
    if (!scanned) return { conflict: entry, abandoned: [] };
    if (!isClaimOfHostScopedDevice(identity, scanned)) continue;
    const conflict = await withDeviceClaimLock(scanned.deviceKey, params.env, async () => {
      const current = readDeviceClaimEntry(resolveDeviceClaimPath(scanned.deviceKey, params.env));
      if (!current) return undefined;
      const judged = await judgeOverlappingHostScopedClaims(
        [current],
        params.stateDir,
        readCurrentOwnerIdentity(),
      );
      const settlement = judged[0]!;
      if (settlement.status === 'available') {
        if (settlement.superseded) abandoned.push(settlement.superseded.deviceKey);
        return undefined;
      }
      if (settlement.status === 'conflict') return settlement.conflict;
      const settled = await settleVerifiedOrphanedClaim(
        settlement.claim,
        params.reconcileOrphanedDeviceClaim,
        params.env,
      );
      return settled.status === 'retained' ? settlement.conflict : undefined;
    });
    if (conflict) return { conflict, abandoned: [] };
  }
  return { abandoned };
}

/**
 * Decides decoded claims for a host acquisition. The record alone settles an unreadable claim and one
 * this daemon abandoned; every other owner is judged, all from one process-table snapshot.
 */
async function judgeOverlappingHostScopedClaims(
  entries: readonly InspectedDeviceClaim[],
  stateDir: string,
  owner: ReturnType<typeof readCurrentOwnerIdentity>,
) {
  const judged = await classifyDeviceClaimEntries(
    entries,
    (claim) => !isAbandonedClaimOfThisDaemon(claim, stateDir, owner),
  );
  return judged.map((entry) => inspectOverlappingHostScopedClaim(entry, stateDir, owner));
}

function inspectOverlappingHostScopedClaim(
  current: InspectedDeviceClaim,
  stateDir: string,
  owner: ReturnType<typeof readCurrentOwnerIdentity>,
): Exclude<InspectedClaimSettlement, { status: 'held' }> {
  if (!current.claim) return { status: 'conflict', conflict: current };
  if (isAbandonedClaimOfThisDaemon(current.claim, stateDir, owner)) {
    return { status: 'available', superseded: current.claim };
  }
  if (!deviceClaimOwnerCannotRelease(current.classification)) {
    return { status: 'conflict', conflict: current };
  }
  return { status: 'reconcile', claim: current.claim, conflict: current };
}

async function removeSupersededScopedClaims(deviceKeys: string[], env: EnvMap): Promise<void> {
  for (const deviceKey of deviceKeys) {
    await withDeviceClaimLock(deviceKey, env, async () =>
      removeSupersededDeviceClaim(deviceKey, env),
    );
  }
}

/**
 * Does this process hold the claim for exactly this device right now? The
 * Apple runner's device-claim arbitration probe (#1320 retained-runner rule):
 * claim authority lets a daemon stop and replace a warm runner whose owner no
 * longer holds the device. Matching is by the canonical local device key —
 * family, Apple OS, and id — never by bare id, so a same-id claim from another
 * platform family grants nothing. Ownership is proven by process identity
 * alone — one process serves one daemon — and an abandoned claim holds the
 * device for nobody, so it grants no authority either.
 */
export function processOwnsActiveDeviceClaim(device: DeviceInfo, env: EnvMap): boolean {
  const deviceKey = canonicalLocalDeviceKey(deviceClaimIdentity(device));
  // The claim's recorded owner is compared without a process-table read of that owner.
  const claim = readDeviceClaimEntry(resolveDeviceClaimPath(deviceKey, env))?.claim;
  return (
    claim !== undefined &&
    claim.deviceKey === deviceKey &&
    !isAbandonedDeviceClaim(claim) &&
    ownerIdentityMatches(
      { pid: claim.ownerPid, startTime: claim.ownerStartTime },
      readCurrentOwnerIdentity(),
    )
  );
}

/** The canonical claim-facing identity of a local device: family, Apple OS, and id. */
export function deviceClaimIdentity(device: DeviceInfo): DeviceIdentity {
  return deviceIdentity({
    ...device,
    ...(isApplePlatform(device.platform) ? { appleOs: resolveDeviceAppleOs(device) } : {}),
  });
}

/**
 * One claim's outcome from `device release --stale`. `released` cleared the
 * claim after resource reconciliation; `retained` has positive stale proof but
 * unsettled resources; `refused` lacks positive proof that the owner cannot
 * release (live, uncertain, corrupt, or PID-reused owners all fail closed);
 * `changed` lost a race with a concurrent owner transition.
 */
export type DeviceClaimStaleReleaseOutcome = {
  fileName: string;
  filePath?: string;
  classification: DeviceClaimClassification;
  status: 'released' | 'retained' | 'refused' | 'changed';
  reason?: string;
  error?: string;
  deviceKey?: string;
  device?: DeviceClaim['device'];
  session?: string;
  workspace?: string;
  stateDir?: string;
  /** The refused claim, for a caller that names its recovery. */
  claim?: DeviceClaim;
};

/**
 * #1320 `device release --stale`: settle and clear every matching claim whose
 * recorded owner provably cannot release it, through the same reconciliation
 * transaction `open` and daemon startup use — resources first, claim last.
 * Everything without that positive proof is reported and left untouched.
 */
export async function releaseProvenStaleDeviceClaims(params: {
  selectors: DeviceClaimSelectors;
  reconcile: DeviceClaimReconciler;
  env: EnvMap;
}): Promise<DeviceClaimStaleReleaseOutcome[]> {
  const outcomes: DeviceClaimStaleReleaseOutcome[] = [];
  for (const entry of await inspectDeviceClaimsAsync(params.selectors, params.env)) {
    outcomes.push(await releaseInspectedStaleClaim(entry, params.reconcile, params.env));
  }
  return outcomes;
}

async function releaseInspectedStaleClaim(
  entry: InspectedDeviceClaim,
  reconcile: DeviceClaimReconciler,
  env: EnvMap,
): Promise<DeviceClaimStaleReleaseOutcome> {
  const claim = entry.claim;
  const base = {
    fileName: entry.fileName,
    ...(entry.filePath ? { filePath: entry.filePath } : {}),
    classification: entry.classification,
    ...(entry.error ? { error: entry.error } : {}),
    ...(entry.deviceKey ? { deviceKey: entry.deviceKey } : {}),
    ...(claim
      ? {
          device: claim.device,
          session: claim.session,
          workspace: claim.workspace,
          stateDir: claim.stateDir,
          claim,
        }
      : {}),
  };
  if (!claim || !deviceClaimOwnerCannotRelease(entry.classification)) {
    return { ...base, status: 'refused', reason: deviceClaimRefusalReason(entry.classification) };
  }
  // A file whose name is not the hash of its own device key is not the file
  // the claim lock protects; releasing through it could unlink something else.
  if (
    resolveDeviceClaimPath(claim.deviceKey, env) !==
    path.join(resolveDeviceClaimRoot(env), entry.fileName)
  ) {
    return { ...base, status: 'refused', reason: 'claim-file-name-mismatch' };
  }
  const { deviceKey, ownerToken } = claim;
  return await withDeviceClaimLock(deviceKey, env, async () => {
    const current = await inspectDeviceClaimFile(resolveDeviceClaimPath(deviceKey, env));
    if (
      !current?.claim ||
      current.claim.ownerToken !== ownerToken ||
      !deviceClaimOwnerCannotRelease(current.classification)
    ) {
      return { ...base, status: 'changed' as const, reason: 'claim-changed-during-release' };
    }
    const result = await settleVerifiedOrphanedClaim(current.claim, reconcile, env);
    if (result.status === 'retained') {
      return { ...base, status: 'retained' as const, reason: result.reason };
    }
    emitDiagnostic({
      level: 'info',
      phase: 'device_claim_stale_released',
      data: { deviceKey },
    });
    return { ...base, status: 'released' as const };
  });
}

/**
 * What releasing a claim actually did. Resolving is not the same as releasing:
 * clearing deliberately leaves a claim it does not own in place, so a caller
 * that reports ownership must read this rather than the absence of a throw.
 *
 *  - `deleted`          — the claim this ownership acquired was removed.
 *  - `absent`           — no claim remains for the device; nothing to remove.
 *  - `ownership-changed`— a decodable claim remains and it is not the one we
 *                         acquired, so a successor owns the device now.
 *  - `unattributable`   — a record remains that yields no attributable claim:
 *                         unreadable or undecodable. This says nothing about who owns the
 *                         device and is NOT evidence we released anything, so a
 *                         caller that is about to forget this claim must hold it
 *                         back and try again rather than read it as superseded.
 */
export type DeviceClaimClearOutcome = 'deleted' | 'absent' | 'ownership-changed' | 'unattributable';

export async function clearDeviceClaim(
  ownership: DeviceClaimSessionOwnership | undefined,
  env: EnvMap,
): Promise<DeviceClaimClearOutcome> {
  if (!ownership) return 'absent';
  return await writeOwnedDeviceClaim(
    ownership,
    env,
    (_claim, claimPath) => {
      try {
        fs.unlinkSync(claimPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return 'absent';
      }
      return 'deleted';
    },
    (conflict) => {
      if (!conflict) return 'absent';
      // `claim` is optional by type precisely to keep a reader from matching against a record that
      // never decoded into a process-owned claim. Present means a successor's record; absent means
      // the file told us nothing we can attribute to either side.
      return conflict.claim ? 'ownership-changed' : 'unattributable';
    },
  );
}

/**
 * What abandoning a claim did, in the terms {@link DeviceClaimClearOutcome} uses:
 *
 *  - `abandoned`        — the claim we acquired now holds the device for nobody.
 *  - `absent`           — no claim remains for the device; nothing to mark.
 *  - `ownership-changed`— a claim remains, but it is not the one we acquired.
 */
export type DeviceClaimAbandonOutcome = 'abandoned' | 'absent' | 'ownership-changed';

/**
 * Keeps the device fenced against every other owner while recording that this claim holds it for
 * nobody. Only the daemon that abandoned it may take it back.
 */
export async function abandonDeviceClaim(
  ownership: DeviceClaimSessionOwnership | undefined,
  env: EnvMap,
): Promise<DeviceClaimAbandonOutcome> {
  if (!ownership) return 'absent';
  return await writeOwnedDeviceClaim(
    ownership,
    env,
    (claim) => {
      const now = Date.now();
      writeDeviceClaim({ ...claim, abandonedAtMs: now, updatedAtMs: now }, env);
      return 'abandoned';
    },
    (conflict) => (conflict ? 'ownership-changed' : 'absent'),
  );
}

/** The claims this daemon abandoned under one session address, which its `close` may clear. */
export function findAbandonedDeviceClaims(params: {
  session: string;
  stateDir: string;
  selectors: DeviceClaimSelectors;
  env: EnvMap;
}): DeviceClaim[] {
  const owner = readCurrentOwnerIdentity();
  return readDeviceClaimEntries(params.selectors, params.env).flatMap(({ claim }) =>
    claim?.session === params.session && isAbandonedClaimOfThisDaemon(claim, params.stateDir, owner)
      ? [claim]
      : [],
  );
}

/**
 * What a renewal found when the claim was no longer the one this session holds: the record that
 * took the device, or nothing at all when the claim is gone.
 */
export type DeviceClaimRenewal =
  | { status: 'renewed' }
  | { status: 'lost'; conflict: InspectedDeviceClaim | undefined };

/**
 * Stamps the instant this ownership was last seen holding the device, which is the instant a later
 * device boot has to postdate before it can invalidate the claim. An existing session that reopened
 * its app vouched for the device again; without this stamp its first claim timestamp would let a
 * foreign `open` read a reboot the owner already came back from as a device nobody owns.
 *
 * Renewal is the owner's check that it still holds the device, so a caller that is about to touch
 * the device on this session's behalf has to treat a lost renewal as losing the device.
 */
export async function renewDeviceClaim(
  ownership: DeviceClaimSessionOwnership | undefined,
  env: EnvMap,
): Promise<DeviceClaimRenewal> {
  if (!ownership) return { status: 'lost', conflict: undefined };
  return await writeOwnedDeviceClaim(
    ownership,
    env,
    (claim) => {
      writeDeviceClaim({ ...claim, updatedAtMs: Date.now() }, env);
      return { status: 'renewed' } as const;
    },
    (conflict) => ({ status: 'lost' as const, conflict }),
  );
}

/**
 * Runs one claim write under the claim lock, for the owner that acquired it, and reports the record
 * that took the device when it is no longer the one that ownership took. Ownership is the recorded
 * token, pid, and start time, so only a lost claim is worth asking the host about.
 */
async function writeOwnedDeviceClaim<O, L>(
  ownership: DeviceClaimSessionOwnership,
  env: EnvMap,
  act: (claim: DeviceClaim, claimPath: string) => O,
  lost: (conflict: InspectedDeviceClaim | undefined) => L,
): Promise<O | L> {
  return await withDeviceClaimLock(ownership.deviceKey, env, async () => {
    const claimPath = resolveDeviceClaimPath(ownership.deviceKey, env);
    const read = readDeviceClaimEntry(claimPath);
    if (!read) return lost(undefined);
    const claim = read.claim;
    if (claim && claimMatchesOwnership(claim, ownership)) return act(claim, claimPath);
    return lost((await classifyDeviceClaimEntry(read)) ?? undefined);
  });
}

export function claimMatchesOwnership(
  claim: DeviceClaim,
  ownership: DeviceClaimSessionOwnership,
): boolean {
  return (
    claim.deviceKey === ownership.deviceKey &&
    claim.ownerToken === ownership.ownerToken &&
    ownerIdentityMatches(
      { pid: claim.ownerPid, startTime: claim.ownerStartTime },
      { pid: ownership.ownerPid, startTime: ownership.ownerStartTime },
    )
  );
}

/**
 * Reconciles claims whose owner can no longer release them and clears only
 * claims whose attributable durable resources reached a safe terminal state.
 *
 * Claims are released on session close and daemon shutdown, but a process that
 * dies abruptly leaves its file behind for proof-oriented recovery, and #2031 a
 * daemon that was replaced while still running leaves one no client can reach.
 *
 * The owner check is repeated under the per-device lock immediately before
 * reconciliation: claim paths are derived from the device key, so a concurrent
 * daemon can replace the same orphaned claim while this scan is still running.
 * Acting on the first read could clear the successor.
 *
 * Deliberately narrower than the CLI's stale filter: `owner-state-dir-gone`
 * describes a LIVE process whose state dir vanished, and deleting that claim
 * could hand its device to a second session. Narrower again for owners that are
 * still running, which this sweep settles only inside `daemonStateDir` — see
 * {@link sweepMayReconcile}.
 */
export async function reconcileOrphanedDeviceClaims(
  reconcile: DeviceClaimReconciler,
  daemonStateDir: string,
  env: EnvMap,
): Promise<{ examined: number; reconciled: number; retained: number; changed: number }> {
  const root = resolveDeviceClaimRoot(env);
  let examined = 0;
  let reconciled = 0;
  let retained = 0;
  let changed = 0;
  // One snapshot judges every owner; only the claims it names as orphaned are re-read under lock.
  for (const scanned of await inspectDeviceClaimsAsync({}, env)) {
    const filePath = path.join(root, scanned.fileName);
    if (
      !scanned.claim ||
      !sweepMayReconcile(scanned.classification, scanned.claim.stateDir, daemonStateDir)
    ) {
      continue;
    }
    examined += 1;
    const { deviceKey, ownerToken } = scanned.claim;
    // A file whose name is not the hash of its own device key is not the file
    // the lock protects, so leave it rather than unlink something else.
    if (resolveDeviceClaimPath(deviceKey, env) !== filePath) {
      retained += 1;
      continue;
    }
    await withDeviceClaimLock(deviceKey, env, async () => {
      const current = await inspectDeviceClaimFile(filePath);
      if (
        !current?.claim ||
        !sweepMayReconcile(current.classification, current.claim.stateDir, daemonStateDir) ||
        current.claim.ownerToken !== ownerToken
      ) {
        changed += 1;
        return;
      }
      const result = await settleVerifiedOrphanedClaim(current.claim, reconcile, env);
      if (result.status === 'retained') {
        retained += 1;
        return;
      }
      reconciled += 1;
    });
  }
  return { examined, reconciled, retained, changed };
}

/**
 * What the unattended startup sweep may settle. A proven-dead owner is
 * reconciled wherever the host-global store holds it, but a superseded owner is
 * still running: finalizing the durable resources attributed to it is only this
 * daemon's business inside the state dir it now serves. A superseded owner
 * elsewhere is settled by {@link acquireDeviceClaim} instead, at the one device
 * a caller actually asked for.
 */
function sweepMayReconcile(
  classification: DeviceClaimClassification,
  ownerStateDir: string,
  daemonStateDir: string,
): boolean {
  if (!deviceClaimOwnerCannotRelease(classification)) return false;
  if (classification !== 'owner-daemon-superseded') return true;
  return path.resolve(ownerStateDir) === path.resolve(daemonStateDir);
}
