import fs from 'node:fs';
import path from 'node:path';
import type { EnvMap } from '@agent-device/kernel/source-value';
import {
  canonicalDeviceId,
  devicesOverlap,
  hostDeviceIdOf,
  isApplePlatform,
  isSerialAddressablePlatform,
  matchesPlatformSelector,
  publicPlatformString,
  type PlatformSelector,
} from '@agent-device/kernel/device';
import {
  classifyOwnerLivenessFromObservation,
  type HostProcessIdentityObservation,
  type OwnerLiveness,
  readHostProcessIdentityObservations,
  readHostProcessIdentityObservationsAsync,
} from '@agent-device/host-kit/process';

import { isSupersededDaemonOwner } from './daemon-registration.ts';
import { resolveDeviceClaimRoot } from '@agent-device/host-kit/path-resolution';
import { claimFileNameMatchesDeviceSelector } from './device-claim-paths.ts';
import { decodeStoredDeviceClaimResult, type DeviceClaim } from './device-claim-record.ts';

export const INCONSISTENT_DEVICE_CLAIM_RECOVERY_NOTE =
  'No supported automatic repair; inspect or move this file only after all users stopped.';

/** How to free a device whose live daemon holds it for no session, so `close` finds nothing. */
export function abandonedDeviceClaimRecovery(
  claim: { device?: DeviceClaim['device']; stateDir: string },
  quoteWord: (value: string) => string,
): string {
  const stateDir = `--state-dir ${quoteWord(claim.stateDir)}`;
  const stop = `agent-device daemon stop ${stateDir}, which also ends that daemon's other sessions`;
  const selector = claim.device ? reopenSelector(claim.device, quoteWord) : undefined;
  const cause = 'No session holds this device because an earlier operation did not finish.';
  if (!selector) return `${cause} Stop the owning daemon: ${stop}.`;
  // A named session keeps `close` from finding the caller's other sessions in that daemon.
  const target = `--session release-device ${stateDir}`;
  return `${cause} Reopen it through the owning daemon, then close it: agent-device open <app> ${selector} ${target} && agent-device close ${target}. Or stop that daemon: ${stop}.`;
}

/** Undefined for a host app, web session or desktop, whose claim id no device selector accepts. */
function reopenSelector(
  device: DeviceClaim['device'],
  quoteWord: (value: string) => string,
): string | undefined {
  if (hostDeviceIdOf(device.id) !== device.id || device.appleOs === 'macos') return undefined;
  const flag = isApplePlatform(device.family)
    ? '--udid'
    : isSerialAddressablePlatform(device.family)
      ? '--serial'
      : undefined;
  if (!flag) return undefined;
  const platform = publicPlatformString({ platform: device.family, appleOs: device.appleOs });
  return `--platform ${quoteWord(platform)} ${flag} ${quoteWord(device.id)}`;
}

export type DeviceClaimClassification = OwnerLiveness | 'inconsistent' | 'owner-daemon-superseded';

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
  const entries = readDeviceClaimEntries(selectors, env);
  return classifyInspectedClaims(
    entries,
    readHostProcessIdentityObservations(claimOwnerPids(entries)),
  );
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
): Promise<InspectedDeviceClaim | null> {
  if (!entry) return null;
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
  const superseded =
    liveness === 'live' && isSupersededDaemonOwner({ ...owner, stateDir: claim.stateDir });
  return { ...entry, classification: superseded ? 'owner-daemon-superseded' : liveness };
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
    case 'owner-process-reused':
    case 'owner-state-dir-gone':
    case 'unknown':
    case 'inconsistent':
      return false;
  }
}
