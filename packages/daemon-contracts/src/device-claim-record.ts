import {
  deviceFieldsFromPublicPlatform,
  decodeDeviceIdentity,
  isPublicPlatform,
  type DeviceIdentity,
} from '@agent-device/kernel/device';
import { isRecord } from '@agent-device/kernel/record';

import { canonicalLocalDeviceKey } from './device-claim-paths.ts';

/** Schema version of a process-owned claim record; v1/v2 records normalize to it on read. */
export const DEVICE_CLAIM_SCHEMA_VERSION = 3;

/**
 * What a claim's record states about who owns it. A current writer always states one.
 * `unstated` is what a record migrated from the released v1/v2 schemas decodes to, because those
 * schemas wrote a command-scoped claim and an open session *named* `transient:<command>`
 * identically; the session label is never re-read as the discriminant. A claim that states no kind
 * can hold and fence a device but can never cover a command.
 */
export type DeviceClaimOwnerKind = 'open-session' | 'transient-command' | 'unstated';

const DEVICE_CLAIM_OWNER_KINDS: readonly DeviceClaimOwnerKind[] = [
  'open-session',
  'transient-command',
  'unstated',
];

/**
 * A claim owned by one process: the session or the sessionless command that took it. Its principal
 * is `ownerPid`/`ownerStartTime`/`ownerToken`, which is what every clearing surface matches on.
 */
export type DeviceClaim = {
  schemaVersion: 3;
  deviceKey: string;
  device: DeviceIdentity & { name: string };
  session: string;
  workspace: string;
  stateDir: string;
  ownerPid: number;
  ownerStartTime: string | null;
  ownerToken: string;
  createdAtMs: number;
  updatedAtMs: number;
  /**
   * The persisted claim-kind discriminant (#3345). Coverage reads this and never the `session`
   * label: an open session may legitimately be named `transient:<command>`, and any printed
   * address can be pasted back into `--session`. It is stored rather than derived from the schema
   * version so a record renewed or abandoned after migration keeps saying the same thing.
   */
  claimOwnerKind: DeviceClaimOwnerKind;
  /** Affirmative owner evidence for local recovery across daemon state directories. */
  unleasedLocal?: true;
  /** The command a `transient-command` claim is scoped to; present for exactly that kind. */
  transientCommand?: string;
  /** Set by `abandonDeviceClaim`; absent while the claim still holds the device for its owner. */
  abandonedAtMs?: number;
};

/**
 * The ownership token a claim grants its holder: everything a clearing surface must match to let
 * that holder release, abandon, or keep fencing the claim, and nothing else.
 */
export type DeviceClaimSessionOwnership = {
  deviceKey: string;
  ownerToken: string;
  ownerPid: number;
  ownerStartTime: string | null;
};

/** An abandoned claim holds the device for nobody, so it grants no authority and fences no daemon. */
export function isAbandonedDeviceClaim(claim: DeviceClaim): boolean {
  return claim.abandonedAtMs !== undefined;
}

/** The ownership token carried by a persisted claim record. */
export function ownershipFromClaim(claim: DeviceClaim): DeviceClaimSessionOwnership {
  return {
    deviceKey: claim.deviceKey,
    ownerToken: claim.ownerToken,
    ownerPid: claim.ownerPid,
    ownerStartTime: claim.ownerStartTime,
  };
}

export type StoredDeviceClaimDecodeResult =
  | { ok: true; claim: DeviceClaim }
  | { ok: false; error: string };

/**
 * Every stored record normalizes to the current schema so that a renewal or an abandon can write a
 * decoded claim back without changing its shape. A v1/v2 record has no kind field, and the session
 * label cannot supply one, so it decodes as `unstated`: it keeps its full principal for clearing,
 * reconciliation, and stale settlement, and states no ownership kind.
 */
export function decodeStoredDeviceClaimResult(value: unknown): StoredDeviceClaimDecodeResult {
  if (!isRecord(value)) return { ok: false, error: 'claim record must be a JSON object' };
  if (value.schemaVersion === DEVICE_CLAIM_SCHEMA_VERSION) return decodeCurrentClaim(value);
  if (value.schemaVersion === 2) return decodeClaimBody(value, 'unstated');
  if (value.schemaVersion === 1) return migrateLegacyClaim(value);
  return {
    ok: false,
    error: `unsupported claim schemaVersion ${JSON.stringify(value.schemaVersion)} (supported: 1, 2, ${DEVICE_CLAIM_SCHEMA_VERSION})`,
  };
}

/**
 * A current record states its kind, and the two kind fields have to agree: a command claim names
 * its command, any other kind names none. Anything else fails the record closed rather than
 * guessing which owner a session label suggests.
 */
function decodeCurrentClaim(raw: Record<string, unknown>): StoredDeviceClaimDecodeResult {
  const { claimOwnerKind, transientCommand } = raw;
  if (!isKnownOwnerKind(claimOwnerKind)) {
    return {
      ok: false,
      error: `unsupported claimOwnerKind ${JSON.stringify(claimOwnerKind)}`,
    };
  }
  const unleasedLocal =
    claimOwnerKind !== 'unstated' && raw.unleasedLocal === true
      ? { unleasedLocal: true as const }
      : {};
  if (claimOwnerKind === 'transient-command') {
    if (!isNonEmptyString(transientCommand)) {
      return { ok: false, error: 'transient-command claim is missing transientCommand' };
    }
    const decoded = decodeClaimBody(raw, claimOwnerKind);
    return decoded.ok
      ? { ok: true, claim: { ...decoded.claim, ...unleasedLocal, transientCommand } }
      : decoded;
  }
  if (transientCommand !== undefined) {
    return { ok: false, error: 'non-transient claim must not specify transientCommand' };
  }
  const decoded = decodeClaimBody(raw, claimOwnerKind);
  return decoded.ok ? { ok: true, claim: { ...decoded.claim, ...unleasedLocal } } : decoded;
}

function isKnownOwnerKind(value: unknown): value is DeviceClaimOwnerKind {
  return (
    typeof value === 'string' && (DEVICE_CLAIM_OWNER_KINDS as readonly string[]).includes(value)
  );
}

function decodeClaimBody(
  raw: Record<string, unknown>,
  claimOwnerKind: DeviceClaimOwnerKind,
): StoredDeviceClaimDecodeResult {
  if (!isRecord(raw.device) || !isNonEmptyString(raw.device.name)) {
    return { ok: false, error: 'claim record is missing a valid device object or device name' };
  }
  const identity = decodeDeviceIdentity(raw.device);
  return identity
    ? decodeClaimFields(raw, identity, raw.device.name, claimOwnerKind)
    : { ok: false, error: 'claim record has an invalid device identity' };
}

/** Released schema-v1 claims differ only in device shape; they state no claim kind. */
function migrateLegacyClaim(raw: Record<string, unknown>): StoredDeviceClaimDecodeResult {
  if (!isRecord(raw.device)) {
    return { ok: false, error: 'claim record is missing a valid device object' };
  }
  const legacy = raw.device;
  const name = legacy.name;
  if (!isNonEmptyString(name)) {
    return { ok: false, error: 'claim record is missing a valid device name' };
  }
  if (!isPublicPlatform(legacy.platform)) {
    return {
      ok: false,
      error: `unsupported legacy device platform ${JSON.stringify(legacy.platform)}`,
    };
  }
  const fields = deviceFieldsFromPublicPlatform(legacy.platform);
  const identity = decodeDeviceIdentity({
    id: legacy.id,
    family: fields.platform,
    kind: legacy.kind,
    target: legacy.target,
    ...(legacy.appleOs === undefined
      ? fields.platform === 'apple'
        ? { appleOs: legacy.platform === 'macos' ? 'macos' : 'ios' }
        : {}
      : { appleOs: legacy.appleOs }),
    ...(legacy.iosPhysicalDeviceBackend === undefined
      ? {}
      : { iosPhysicalDeviceBackend: legacy.iosPhysicalDeviceBackend }),
  });
  return identity
    ? decodeClaimFields(raw, identity, name, 'unstated')
    : { ok: false, error: 'claim record has an invalid legacy device identity' };
}

function decodeClaimFields(
  raw: Record<string, unknown>,
  identity: DeviceIdentity,
  name: string,
  claimOwnerKind: DeviceClaimOwnerKind,
): StoredDeviceClaimDecodeResult {
  const location = decodeClaimLocation(raw);
  if (!location.ok) return location;
  const owner = decodeClaimOwner(raw);
  if (!owner.ok) return owner;
  const timestamps = decodeClaimTimestamps(raw);
  if (!timestamps.ok) return timestamps;
  const expectedKey = canonicalLocalDeviceKey(identity);
  if (location.value.deviceKey !== expectedKey) {
    return {
      ok: false,
      error: `claim deviceKey "${location.value.deviceKey}" does not match canonical key "${expectedKey}"`,
    };
  }
  return {
    ok: true,
    claim: {
      schemaVersion: DEVICE_CLAIM_SCHEMA_VERSION,
      ...location.value,
      device: { ...identity, name },
      ...owner.value,
      ...timestamps.value,
      claimOwnerKind,
    },
  };
}

/**
 * The claim `session` recorded for a command-scoped claim. Lives with the record so the label and
 * its inverse stay one owner; `claimOwnerKind` is what decides a kind, never this shape.
 */
export function transientDeviceClaimSession(command: string): string {
  return `${TRANSIENT_CLAIM_LABEL_PREFIX}${command}`;
}

const TRANSIENT_CLAIM_LABEL_PREFIX = 'transient:';

type FieldDecodeResult<T> = { ok: true; value: T } | { ok: false; error: string };

function decodeClaimLocation(
  raw: Record<string, unknown>,
): FieldDecodeResult<Pick<DeviceClaim, 'deviceKey' | 'session' | 'workspace' | 'stateDir'>> {
  const missing: string[] = [];
  const deviceKey = readNonEmptyString(raw.deviceKey);
  if (!deviceKey) missing.push('deviceKey');
  const session = readNonEmptyString(raw.session);
  if (!session) missing.push('session');
  const workspace = readNonEmptyString(raw.workspace);
  if (!workspace) missing.push('workspace');
  const stateDir = readNonEmptyString(raw.stateDir);
  if (!stateDir) missing.push('stateDir');
  if (!deviceKey || !session || !workspace || !stateDir) {
    return {
      ok: false,
      error: `claim record is missing required location field(s): ${missing.join(', ')}`,
    };
  }
  return { ok: true, value: { deviceKey, session, workspace, stateDir } };
}

function decodeClaimOwner(
  raw: Record<string, unknown>,
): FieldDecodeResult<Pick<DeviceClaim, 'ownerPid' | 'ownerStartTime' | 'ownerToken'>> {
  const invalid: string[] = [];
  const { ownerPid, ownerStartTime } = raw;
  const ownerToken = readNonEmptyString(raw.ownerToken);
  if (!isPositiveInteger(ownerPid)) invalid.push('ownerPid');
  if (ownerStartTime !== null && !isNonEmptyString(ownerStartTime)) invalid.push('ownerStartTime');
  if (!ownerToken) invalid.push('ownerToken');
  if (
    !isPositiveInteger(ownerPid) ||
    !ownerToken ||
    (ownerStartTime !== null && !isNonEmptyString(ownerStartTime))
  ) {
    return {
      ok: false,
      error: `claim record has invalid owner field(s): ${invalid.join(', ')}`,
    };
  }
  return { ok: true, value: { ownerPid, ownerStartTime, ownerToken } };
}

function decodeClaimTimestamps(
  raw: Record<string, unknown>,
): FieldDecodeResult<Pick<DeviceClaim, 'createdAtMs' | 'updatedAtMs' | 'abandonedAtMs'>> {
  const invalid: string[] = [];
  const { createdAtMs, updatedAtMs, abandonedAtMs } = raw;
  if (!isFiniteNumber(createdAtMs)) invalid.push('createdAtMs');
  if (!isFiniteNumber(updatedAtMs)) invalid.push('updatedAtMs');
  if (abandonedAtMs !== undefined && !isFiniteNumber(abandonedAtMs)) invalid.push('abandonedAtMs');
  if (
    !isFiniteNumber(createdAtMs) ||
    !isFiniteNumber(updatedAtMs) ||
    (abandonedAtMs !== undefined && !isFiniteNumber(abandonedAtMs))
  ) {
    return {
      ok: false,
      error: `claim record has invalid timestamp field(s): ${invalid.join(', ')}`,
    };
  }
  return {
    ok: true,
    value: {
      createdAtMs,
      updatedAtMs,
      ...(isFiniteNumber(abandonedAtMs) ? { abandonedAtMs } : {}),
    },
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function readNonEmptyString(value: unknown): string | null {
  return isNonEmptyString(value) ? value : null;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
