import fs from 'node:fs';
import path from 'node:path';
import type { EnvMap } from '@agent-device/kernel/source-value';
import {
  canonicalDeviceId,
  deviceIdentityFlag,
  devicesOverlap,
  hostDeviceIdOf,
  matchesPlatformSelector,
  type PlatformSelector,
} from '@agent-device/kernel/device';
import {
  classifyOwnerLivenessFromObservation,
  type HostProcessIdentityObservation,
  type OwnerLiveness,
  readHostProcessIdentityObservations,
  readHostProcessIdentityObservationsAsync,
} from '@agent-device/host-kit/process';

import { isDaemonOwnerReachable, isSupersededDaemonOwner } from './daemon-registration.ts';
import { resolveDeviceClaimRoot } from '@agent-device/host-kit/path-resolution';
import { claimFileNameMatchesDeviceSelector } from './device-claim-paths.ts';
import {
  decodeStoredDeviceClaimResult,
  isAbandonedDeviceClaim,
  type DeviceClaim,
} from './device-claim-record.ts';

export const INCONSISTENT_DEVICE_CLAIM_RECOVERY_NOTE =
  'No supported automatic repair; inspect or move this file only after all users stopped.';

/**
 * The `close` that releases an abandoned claim, addressed to its recorded session and device in the
 * owning daemon. It also ends a session of that name on that device, and is refused while the name
 * belongs to a session elsewhere. Undefined where no client can reach that daemon, or where it would
 * refuse the caller.
 */
export function abandonedDeviceClaimReleaseCommand(
  claim: DeviceClaim,
  quoteWord: (value: string) => string,
): string | undefined {
  const owner = {
    pid: claim.ownerPid,
    startTime: claim.ownerStartTime,
    stateDir: claim.stateDir,
  };
  if (!claim.unleasedLocal || !isDaemonOwnerReachable(owner)) return undefined;
  const { family, id } = claim.device;
  const identityFlag = deviceIdentityFlag(family);
  return [
    'agent-device close',
    // The explicit platform overrides an environment default that would refuse the device flag.
    `--platform ${family}`,
    ...(identityFlag ? [`--${identityFlag} ${quoteWord(id)}`] : []),
    // A strip lock from the environment would move the close to a live session on another platform.
    '--session-lock reject',
    `--session ${quoteWord(claim.session)}`,
    `--state-dir ${quoteWord(claim.stateDir)}`,
  ].join(' ');
}

/**
 * Whose the device is. `live` holds it for a session or a running request; `abandoned` holds it for
 * neither, in a daemon that can still release it.
 */
export type DeviceClaimClassification =
  | OwnerLiveness
  | 'abandoned'
  | 'inconsistent'
  | 'owner-daemon-superseded';

/** One inspected claim file. */
export type InspectedDeviceClaim = {
  fileName: string;
  filePath?: string;
  deviceKey?: string;
  claim?: DeviceClaim;
  classification: DeviceClaimClassification;
  error?: string;
};

export type DeviceClaimSelectors = {
  platform?: PlatformSelector;
  device?: string;
  udid?: string;
  serial?: string;
};

type OwnerObservations = ReadonlyMap<number, HostProcessIdentityObservation>;

/**
 * Every matching claim, judged from one process-table snapshot. This one blocks for that snapshot,
 * which suits a one-shot CLI; a daemon path uses {@link inspectDeviceClaimsAsync}.
 */
export function inspectDeviceClaims(
  selectors: DeviceClaimSelectors,
  env: EnvMap,
): InspectedDeviceClaim[] {
  return inspectDeviceStatus(selectors, env).claims;
}

export type StatusOwnerObservation = (
  entry: InspectedDeviceClaim,
) => HostProcessIdentityObservation | undefined;

/** Only the process observation survives the canonical reread within one status report. */
export function inspectDeviceStatus(selectors: DeviceClaimSelectors, env: EnvMap) {
  const entries = readDeviceClaimEntries(selectors, env);
  const observations = readHostProcessIdentityObservations(claimOwnerPids(entries));
  const claims = classifyInspectedClaims(entries, observations);
  const owners = new Map(
    claims
      .filter(({ classification }) => classification === 'live' || classification === 'abandoned')
      .map(({ filePath, claim }) => [filePath, claim]),
  );
  const observationFor: StatusOwnerObservation = ({ filePath, claim }) => {
    const previous = owners.get(filePath);
    if (
      !claim ||
      !previous ||
      previous.deviceKey !== claim.deviceKey ||
      previous.ownerPid !== claim.ownerPid ||
      previous.ownerToken !== claim.ownerToken ||
      previous.ownerStartTime !== claim.ownerStartTime
    )
      return undefined;
    const observed = observations.get(claim.ownerPid);
    return observed?.startTime === claim.ownerStartTime ? observed : undefined;
  };
  return { claims, observationFor };
}

/** {@link inspectDeviceClaims} with the snapshot taken off the event loop. */
export async function inspectDeviceClaimsAsync(
  selectors: DeviceClaimSelectors,
  env: EnvMap,
): Promise<InspectedDeviceClaim[]> {
  return await classifyDeviceClaimEntries(readDeviceClaimEntries(selectors, env));
}

/**
 * Every matching claim file, decoded and not judged, as {@link readDeviceClaimEntry} reads one. A
 * claim directory that cannot be listed is one `unknown` entry, so it never reads as empty.
 */
export function readDeviceClaimEntries(
  selectors: DeviceClaimSelectors,
  env: EnvMap,
): InspectedDeviceClaim[] {
  const root = resolveDeviceClaimRoot(env);
  const listed = readClaimDirectory(root);
  if ('claims' in listed) return listed.claims;
  return listed.entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => readDeviceClaimEntry(path.join(root, entry.name)))
    .filter((entry): entry is InspectedDeviceClaim => entry !== null)
    .filter((entry) => matchesClaimSelectors(entry, selectors));
}

function claimOwnerPids(entries: readonly InspectedDeviceClaim[]): number[] {
  return entries.flatMap((entry) => (entry.claim ? [entry.claim.ownerPid] : []));
}

function classifyInspectedClaims(
  entries: readonly InspectedDeviceClaim[],
  observations: OwnerObservations,
  ownerDecides: (claim: DeviceClaim) => boolean = () => true,
): InspectedDeviceClaim[] {
  return entries.map((entry) =>
    entry.claim && ownerDecides(entry.claim)
      ? classifyInspectedClaim(entry, observations.get(entry.claim.ownerPid) ?? null)
      : entry,
  );
}

function readClaimDirectory(
  root: string,
): { entries: fs.Dirent[] } | { claims: InspectedDeviceClaim[] } {
  try {
    return { entries: fs.readdirSync(root, { withFileTypes: true }) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { claims: [] };
    return {
      claims: [
        {
          fileName: path.basename(root),
          filePath: root,
          classification: 'unknown',
          error: String(error),
        },
      ],
    };
  }
}

function matchesClaimSelectors(
  entry: InspectedDeviceClaim,
  selectors: DeviceClaimSelectors,
): boolean {
  const claim = entry.claim;
  if (!claim) return matchesUndecodedClaimSelectors(entry.fileName, selectors);
  return [
    matchesClaimId(claim, selectors.udid ?? selectors.serial),
    matchesClaimDevice(claim, selectors.device),
    matchesClaimPlatform(claim, selectors.platform),
  ].every(Boolean);
}

/**
 * Unscoped queries keep every undecodable/unreadable claim visible. Scoped queries match an
 * undecoded record when its canonical SHA-256 filename proves it belongs to the selected device
 * (or, for an app/web-session selector, its host) under the requested platform. Host-level
 * selectors on platforms that host scoped devices (`macos`, `apple`, `web`) also keep undecodable
 * files visible because SHA-256 filenames cannot rule out an undecodable `:app:` / `:session:`
 * claim on that host, matching `devicesOverlap` and fail-closed host acquisition.
 */
function matchesUndecodedClaimSelectors(
  fileName: string,
  selectors: DeviceClaimSelectors,
): boolean {
  const hasSelector = Boolean(
    selectors.platform || selectors.device || selectors.udid || selectors.serial,
  );
  if (!hasSelector) return true;
  const expectedId = selectors.udid ?? selectors.serial ?? selectors.device;
  if (!expectedId) return false;
  if (selectors.device && selectors.device !== expectedId) return false;
  if (claimFileNameMatchesDeviceSelector(fileName, expectedId, selectors.platform)) return true;
  const canonicalId = canonicalDeviceId(expectedId);
  return (
    platformSelectorCanHostScopedDevices(selectors.platform) &&
    hostDeviceIdOf(canonicalId) === canonicalId
  );
}

function platformSelectorCanHostScopedDevices(platform: PlatformSelector | undefined): boolean {
  return platform === 'macos' || platform === 'apple' || platform === 'web';
}

/** A host selector also matches its app devices' claims, and an app device selector its host's. */
function matchesClaimId(claim: DeviceClaim, expectedId: string | undefined): boolean {
  return !expectedId || devicesOverlap(claim.device.id, expectedId);
}

function matchesClaimDevice(claim: DeviceClaim, device: string | undefined): boolean {
  return !device || claim.device.name === device || claim.device.id === device;
}

function matchesClaimPlatform(claim: DeviceClaim, platform: PlatformSelector | undefined): boolean {
  return matchesPlatformSelector(
    { platform: claim.device.family, appleOs: claim.device.appleOs },
    platform,
  );
}

/** One claim file, judged off the event loop. */
export async function inspectDeviceClaimFile(
  filePath: string,
): Promise<InspectedDeviceClaim | null> {
  return await classifyDeviceClaimEntry(readDeviceClaimEntry(filePath));
}

/** Judges the owner of a claim file already read by {@link readDeviceClaimEntry}. */
export async function classifyDeviceClaimEntry(
  entry: InspectedDeviceClaim | null,
  observationFor?: StatusOwnerObservation,
): Promise<InspectedDeviceClaim | null> {
  if (!entry) return null;
  const observed = observationFor?.(entry);
  if (observed) return classifyInspectedClaim(entry, observed);
  return (await classifyDeviceClaimEntries([entry]))[0]!;
}

/**
 * Judges, from one process-table snapshot and in the given order, the owners of the entries whose
 * claim `ownerDecides` selects. Every other entry returns as read, and selecting none asks the host
 * nothing.
 */
export async function classifyDeviceClaimEntries(
  entries: readonly InspectedDeviceClaim[],
  ownerDecides: (claim: DeviceClaim) => boolean = () => true,
): Promise<InspectedDeviceClaim[]> {
  const pids = claimOwnerPids(entries.filter((entry) => entry.claim && ownerDecides(entry.claim)));
  if (pids.length === 0) return [...entries];
  const observations = await readHostProcessIdentityObservationsAsync(pids);
  return classifyInspectedClaims(entries, observations, ownerDecides);
}

/**
 * One claim file, decoded and not judged: its `classification` is `unknown` until
 * {@link classifyDeviceClaimEntry} asks the host about the owner. A caller that compares only the
 * recorded owner token, pid, and start time needs no process-table read at all.
 */
export function readDeviceClaimEntry(filePath: string): InspectedDeviceClaim | null {
  const fileName = path.basename(filePath);
  try {
    return inspectClaimContents(fileName, filePath, fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    return {
      fileName,
      filePath,
      classification: 'unknown',
      error: String(error),
    };
  }
}

function inspectClaimContents(
  fileName: string,
  filePath: string,
  contents: string,
): InspectedDeviceClaim {
  try {
    const parsed = JSON.parse(contents) as unknown;
    const decoded = decodeStoredDeviceClaimResult(parsed);
    if (!decoded.ok) {
      return { fileName, filePath, classification: 'inconsistent', error: decoded.error };
    }
    return {
      fileName,
      filePath,
      deviceKey: decoded.claim.deviceKey,
      claim: decoded.claim,
      classification: 'unknown',
    };
  } catch (error) {
    return { fileName, filePath, classification: 'inconsistent', error: String(error) };
  }
}

function classifyInspectedClaim(
  entry: InspectedDeviceClaim,
  observation: Parameters<typeof classifyOwnerLivenessFromObservation>[1],
): InspectedDeviceClaim {
  const claim = entry.claim;
  if (!claim) return entry;
  const owner = { pid: claim.ownerPid, startTime: claim.ownerStartTime };
  const liveness = classifyOwnerLivenessFromObservation(
    { owner, stateDir: claim.stateDir },
    observation,
  );
  // A live owner holds a device exclusively only while it can still be asked to
  // release it. #2031: a replaced daemon keeps running and keeps its claim, but
  // clients reach the successor published for its state dir instead, so the
  // claim names a session no `session list` reports and no `close` can reach.
  if (liveness !== 'live') return { ...entry, classification: liveness };
  if (isSupersededDaemonOwner({ ...owner, stateDir: claim.stateDir }))
    return { ...entry, classification: 'owner-daemon-superseded' };
  return { ...entry, classification: isAbandonedDeviceClaim(claim) ? 'abandoned' : 'live' };
}

/** Claims hidden by the default status view and exposed through `device status --stale`. */
export function deviceClaimRequiresStaleInspection(
  classification: DeviceClaimClassification,
): boolean {
  switch (classification) {
    case 'owner-process-dead':
    case 'owner-process-reused':
    case 'owner-state-dir-gone':
    case 'owner-daemon-superseded':
      return true;
    case 'live':
    case 'abandoned':
    case 'unknown':
    case 'inconsistent':
      return false;
  }
}

/**
 * The typed reason a caller gives when it refuses to take a device from the owner a classification
 * describes, or refuses to settle that owner's claim. `device release --stale` reports these for the
 * claims it leaves alone, and `device status` reports them as the reason a device is not acquirable,
 * so one vocabulary answers both.
 *
 * The dead and superseded entries describe owners that can no longer release their claim, for a claim
 * that still cannot be settled for a reason the owner is not: a claim file named for a different
 * device, or a settlement that never reached this claim.
 *
 * A lookup rather than a switch: a `Record` stays a flat table TypeScript still checks for
 * exhaustiveness, so a classification dropped from `DeviceClaimClassification` fails to compile here
 * exactly as it would a missing `case`.
 */
const DEVICE_CLAIM_REFUSAL_REASONS: Readonly<
  Record<DeviceClaimClassification, DeviceClaimRefusalReason>
> = Object.freeze({
  live: 'live-owner',
  abandoned: 'live-owner',
  'owner-process-reused': 'owner-pid-reused',
  'owner-state-dir-gone': 'owner-process-still-running',
  unknown: 'owner-liveness-unknown',
  inconsistent: 'claim-record-inconsistent',
  'owner-process-dead': 'claim-record-unreadable',
  'owner-daemon-superseded': 'claim-record-unreadable',
});

export type DeviceClaimRefusalReason =
  | 'live-owner'
  | 'owner-pid-reused'
  | 'owner-process-still-running'
  | 'owner-liveness-unknown'
  | 'claim-record-inconsistent'
  | 'claim-record-unreadable';

/** The refusal reason a classification names. A total lookup, so no caller re-derives it. */
export function deviceClaimRefusalReason(
  classification: DeviceClaimClassification,
): DeviceClaimRefusalReason {
  return DEVICE_CLAIM_REFUSAL_REASONS[classification];
}

/**
 * Claims whose recorded owner can no longer release them, and which
 * reconciliation may therefore settle once exact-owner resource recovery
 * reaches a terminal state. Both members are proofs about the owner, never
 * about the resource: `owner-process-dead` is a process that exited,
 * `owner-daemon-superseded` one that still runs but no longer serves the state
 * dir its claim was taken in.
 */
export function deviceClaimOwnerCannotRelease(classification: DeviceClaimClassification): boolean {
  switch (classification) {
    case 'owner-process-dead':
    case 'owner-daemon-superseded':
      return true;
    case 'live':
    case 'abandoned':
    case 'owner-process-reused':
    case 'owner-state-dir-gone':
    case 'unknown':
    case 'inconsistent':
      return false;
  }
}
