import {
  deviceFieldsFromPublicPlatform,
  matchesDeviceNameSelector,
  resolveDevice,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import {
  buildConnectionDeviceKey,
  parseConnectionDeviceKey,
  resolveConnectionDeviceScope,
  type ConnectionDeviceScope,
  type RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { AppError } from '@agent-device/kernel/errors';
import {
  CONNECTION_SCOPE_REASONS,
  deviceSpecUnsupportedError,
  leaseDeviceNeedsError,
  LEASE_DEVICE_SPEC_KEYS,
  LEASE_REASONS,
  requireLeaseDeviceSpec,
} from '@agent-device/contracts/lease-scope';
import type { Lease, LeaseDevice, LeaseDeviceSpec } from '@agent-device/contracts/client';
import type { LeaseBackend } from '@agent-device/kernel/contracts';
import type { CliFlags } from '@agent-device/contracts/command';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import type { LeaseLedger } from './connection-lease-transaction.ts';
import { INTERNAL_COMMANDS, PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { resolveDaemonCommandName } from '@agent-device/command-registry/registry';

const proxyLeaseAllocatingDaemonCommands: ReadonlySet<string> = new Set([
  PUBLIC_COMMANDS.open,
  PUBLIC_COMMANDS.install,
  PUBLIC_COMMANDS.reinstall,
  PUBLIC_COMMANDS.uninstall,
  INTERNAL_COMMANDS.installSource,
]);

export function acceptsLeaseDeviceSpec(command: string): boolean {
  return proxyLeaseAllocatingDaemonCommands.has(resolveDaemonCommandName(command));
}

export function restoresBookedDeviceOnly(command: string, state: RemoteConnectionState): boolean {
  return command === 'build' && state.cloudSession !== undefined;
}

type MaterializedLease = { lease: Lease; allocated: boolean };

export type ResolvedLeaseState = {
  state: RemoteConnectionState;
  /** The allocation names no device; the device comes from the lease the daemon returns. */
  allocateBySpec?: boolean;
};

/**
 * Decides which device a proxy lease is for. A request with an exact identity and no device spec
 * picks the device here and points `flags` at it; any other allocating request is allocated by spec.
 */
export async function resolveProxyLeaseState(options: {
  command: string;
  client: AgentDeviceClient;
  state: RemoteConnectionState;
  flags: CliFlags;
  leaseBackend?: LeaseBackend;
}): Promise<ResolvedLeaseState> {
  // A selector for the device the saved lease already names reuses that lease without inventory.
  if (options.state.leaseId && selectsLeasedDevice(options.state.deviceKey, options.flags)) {
    return { state: options.state };
  }
  if (!acceptsLeaseDeviceSpec(options.command)) {
    return savedProxyLease(options.command, options.state, options.flags);
  }
  // A device spec is only for the backend behind the proxy to read, so the device is never picked
  // here from an inventory that cannot answer it.
  if (hasLeaseDeviceSpec(options.flags)) {
    if (!options.leaseBackend) {
      throw new AppError(
        'INVALID_ARGS',
        `${options.command} with --os, --image-tag, --device-mode, --device-baseline, --device-needs or --physical requires --platform or --lease-backend so the proxy backend knows which device family to pick from.`,
      );
    }
    return { state: options.state, allocateBySpec: true };
  }
  // The service behind a proxy may create or choose the device only when it allocates, so without
  // an exact identity the request carries the selectors and the lease names the device.
  if (!options.flags.udid && !options.flags.serial && options.leaseBackend) {
    return { state: options.state, allocateBySpec: true };
  }
  return await resolveProxyLeaseStateLocally(options);
}

function savedProxyLease(
  command: string,
  state: RemoteConnectionState,
  flags: CliFlags,
): ResolvedLeaseState {
  if (restoresBookedDeviceOnly(command, state)) {
    const booked = parseConnectionDeviceKey(state.deviceKey);
    if (booked?.identityFlag) {
      const conflict = leasedIdentityConflict(state, flags, booked);
      if (conflict) throw conflict;
      flags[booked.identityFlag] = booked.id;
      return { state };
    }
  } else if (state.leaseId && state.deviceKey) return { state };
  throw new AppError(
    'INVALID_ARGS',
    'No active proxy device lease for this session; run open first.',
  );
}

function selectsLeasedDevice(deviceKey: string | undefined, flags: CliFlags): boolean {
  const leased = parseConnectionDeviceKey(deviceKey);
  const selected = leased?.identityFlag === 'udid' ? flags.udid : flags.serial;
  return (
    leased !== undefined && selected === leased.id && !flags.device && !hasLeaseDeviceSpec(flags)
  );
}

function hasLeaseDeviceSpec(flags: CliFlags): boolean {
  return requireLeaseDeviceSpec(flags).keys.length > 0;
}

async function resolveProxyLeaseStateLocally(options: {
  client: AgentDeviceClient;
  state: RemoteConnectionState;
  flags: CliFlags;
  leaseBackend?: LeaseBackend;
}): Promise<{ state: RemoteConnectionState }> {
  const device = await resolveSelectedDevice(options.client, options.flags);
  const scope = resolveConnectionDeviceScope(device);
  applyDeviceScopeSelector(options.flags, scope);
  return {
    state: {
      ...options.state,
      deviceKey: buildConnectionDeviceKey(scope),
      leaseBackend: options.state.leaseBackend ?? options.leaseBackend ?? scope.leaseBackend,
      platform: scope.platform,
      target: options.state.target ?? scope.target,
      updatedAt: new Date().toISOString(),
    },
  };
}

/**
 * Takes the device from a lease allocated by spec: the one its `deviceKey` names, whether the daemon
 * just picked it or the lease is renewed. A daemon that predates picking leaves the key of a new
 * lease unset, so an owned lease is released before the device is picked here and allocated by its
 * key. Every lease this client allocates therefore names its device; a renewed lease that names
 * none was supplied from outside, so it is refused and never released.
 *
 * A request that names a device spec has no such fallback: a new lease that does not echo the
 * granted device in `lease.device`, that reports a slim simulator for a `full` request, or that
 * does not report the requested baseline in `lease.device.baseline`, did not honour the spec,
 * so it is released and the request fails with `device-spec-unsupported`.
 * A lease that reports no mode is accepted: the mode is then unconfirmed. A renewed lease serves
 * the request only when every spec key it names equals the one the lease was allocated by.
 * Once a lease is bound,
 * the spec leaves the command flags: the device it chose is named by its identity instead.
 */
export async function bindLeaseNamedDevice(options: {
  client: AgentDeviceClient;
  state: RemoteConnectionState;
  flags: CliFlags;
  leaseBackend: LeaseBackend;
  materialized: MaterializedLease;
  leaseLedger: LeaseLedger;
  allocateByDeviceKey(state: RemoteConnectionState, flags: CliFlags): Promise<MaterializedLease>;
}): Promise<{ state: RemoteConnectionState; materialized: MaterializedLease }> {
  const { client, flags, materialized, leaseLedger } = options;
  const { lease, allocated } = materialized;
  const { spec, keys: specKeys } = requireLeaseDeviceSpec(flags);
  const leased = parseConnectionDeviceKey(lease.deviceKey);
  await assertConfirmedLeaseSpec(options.state, materialized, leaseLedger, leased, spec, specKeys);
  if (leased) {
    const identityConflict = leasedIdentityConflict(options.state, flags, leased);
    if (identityConflict) throw await releaseRefusedLease(leaseLedger, lease, identityConflict);
    if (!allocated) {
      assertLeaseSpecMatchesRequest(options.state, lease, spec, specKeys, leased);
      await assertLeasedDeviceMatchesRequest(client, options.state, flags, leased);
    }
    applyDeviceScopeSelector(flags, leased);
    for (const key of LEASE_DEVICE_SPEC_KEYS) delete flags[key];
    return {
      state: {
        ...options.state,
        deviceKey: buildConnectionDeviceKey(leased),
        platform: leased.platform,
        target: options.state.target ?? leased.target,
        ...(allocated
          ? { leaseDeviceSpec: { leaseId: lease.leaseId, spec, device: lease.device } }
          : {}),
      },
      materialized,
    };
  }
  if (!allocated) throw unboundLeaseError(options.state, lease);
  const retired = await leaseLedger.end(lease.leaseId);
  if (retired === undefined) throw unboundLeaseError(options.state, lease);
  const resolved = await resolveProxyLeaseStateLocally(options);
  return {
    state: resolved.state,
    materialized: await options.allocateByDeviceKey(resolved.state, flags),
  };
}

async function assertConfirmedLeaseSpec(
  state: RemoteConnectionState,
  { lease, allocated }: MaterializedLease,
  ledger: LeaseLedger,
  leased: ConnectionDeviceScope | undefined,
  spec: LeaseDeviceSpec,
  keys: readonly (keyof LeaseDeviceSpec)[],
): Promise<void> {
  const reused = !allocated || lease.created === false;
  const recorded = reused ? recordedLeaseDeviceSpec(state, lease.leaseId) : undefined;
  const error = leaseDeviceNeedsError(
    spec.deviceNeeds,
    lease.device?.needs ?? recorded?.spec.deviceNeeds,
    reused,
    { session: state.session, leaseId: lease.leaseId },
  );
  if (error) {
    throw lease.created === true ? await releaseRefusedLease(ledger, lease, error) : error;
  }
  if (allocated && keys.length > 0 && (!leased || !leaseHonoursSpec(lease, spec))) {
    throw await refuseUnhonouredSpecLease(ledger, state, lease, keys);
  }
}

function leaseHonoursSpec(lease: Lease, spec: LeaseDeviceSpec): boolean {
  if (!lease.device) return false;
  if (spec.deviceBaseline !== undefined && lease.device.baseline?.name !== spec.deviceBaseline) {
    return false;
  }
  // Full is a guarantee and slim is best effort, so a full grant serves a slim request.
  return !(spec.deviceMode === 'full' && lease.device.deviceMode === 'slim');
}

async function refuseUnhonouredSpecLease(
  leaseLedger: LeaseLedger,
  state: RemoteConnectionState,
  lease: Lease,
  keys: readonly string[],
): Promise<AppError> {
  return await releaseRefusedLease(
    leaseLedger,
    lease,
    deviceSpecUnsupportedError(
      keys,
      'The proxy backend leased a device without confirming the requested device spec.',
      { session: state.session, leaseId: lease.leaseId },
    ),
  );
}

async function releaseRefusedLease(
  leaseLedger: LeaseLedger,
  lease: Lease,
  failure: AppError,
): Promise<AppError> {
  try {
    const outcome = await leaseLedger.end(lease.leaseId, failure);
    if (outcome !== undefined) failure.details = { ...failure.details, released: outcome.released };
  } catch {
    // end() records the failure; only confirmed creation permits the caller's rollback retry.
  }
  return failure;
}

/**
 * A renewed lease serves a request only when every spec key the request names equals the one the
 * lease was allocated by. A key the request leaves out keeps the lease's value.
 */
function assertLeaseSpecMatchesRequest(
  state: RemoteConnectionState,
  lease: Lease,
  requested: LeaseDeviceSpec,
  requestedKeys: readonly (keyof LeaseDeviceSpec)[],
  leased: ConnectionDeviceScope,
): void {
  const bound = recordedLeaseDeviceSpec(state, lease.leaseId)?.spec ?? {};
  // Feature sets have already been checked against the grant or the recorded lease.
  const conflicting = requestedKeys.filter(
    (key) => key !== 'deviceNeeds' && requested[key] !== bound[key],
  );
  if (conflicting.length === 0) return;
  throw new AppError(
    'INVALID_ARGS',
    'Active remote connection is already bound to a device leased by a different device spec. Re-run connect --force to replace it.',
    {
      session: state.session,
      deviceKey: buildConnectionDeviceKey(leased),
      keys: conflicting,
      deviceSpec: bound,
      requestedDeviceSpec: requested,
      reason: CONNECTION_SCOPE_REASONS.device.reason,
    },
  );
}

/**
 * A lease serves a request naming `--udid` or `--serial` only when it leases that device; a new
 * lease for another device is released by the caller.
 */
function leasedIdentityConflict(
  state: RemoteConnectionState,
  flags: CliFlags,
  leased: ConnectionDeviceScope,
): AppError | undefined {
  const requested = flags.udid ?? flags.serial;
  if (requested === undefined || requested === leased.id) return undefined;
  return new AppError(
    'INVALID_ARGS',
    'Active remote connection is already bound to a different device. Re-run connect --force to replace it.',
    {
      session: state.session,
      deviceKey: buildConnectionDeviceKey(leased),
      requestedDevice: requested,
      reason: CONNECTION_SCOPE_REASONS.device.reason,
    },
  );
}

function recordedLeaseDeviceSpec(
  state: RemoteConnectionState,
  leaseId: string | undefined,
): RemoteConnectionState['leaseDeviceSpec'] {
  return leaseId && state.leaseDeviceSpec?.leaseId === leaseId ? state.leaseDeviceSpec : undefined;
}

/** The device a proxy backend granted for the lease the connection holds now, if it named one. */
export function grantedLeaseDevice(state: RemoteConnectionState): LeaseDevice | undefined {
  return recordedLeaseDeviceSpec(state, state.leaseId)?.device;
}

function unboundLeaseError(state: RemoteConnectionState, lease: Lease): AppError {
  return new AppError(
    'UNAUTHORIZED',
    'The active proxy lease names no device this client can use.',
    {
      session: state.session,
      leaseId: lease.leaseId,
      deviceKey: lease.deviceKey,
      reason: LEASE_REASONS.scopeMismatch.reason,
      hint: 'Use a lease that names its device, or drop the lease id from the remote config and flags so open allocates one.',
    },
  );
}

/**
 * A renewed lease serves a request only when its device matches every selector the request names.
 * Platform and target are already checked against the connection record; the device name and the
 * simulator-set and allowlist scopes are checked against the daemon's inventory.
 */
async function assertLeasedDeviceMatchesRequest(
  client: AgentDeviceClient,
  state: RemoteConnectionState,
  flags: CliFlags,
  leased: ConnectionDeviceScope,
): Promise<void> {
  const deviceName = flags.device;
  if (!deviceName && !flags.iosSimulatorDeviceSet && !flags.androidDeviceAllowlist) return;
  const devices = await client.devices.list({
    platform: leased.platform,
    target: leased.target,
    iosSimulatorDeviceSet: flags.iosSimulatorDeviceSet,
    androidDeviceAllowlist: flags.androidDeviceAllowlist,
  });
  const matches = devices.some(
    (device) =>
      device.id === leased.id && (!deviceName || matchesDeviceNameSelector(device, deviceName)),
  );
  if (matches) return;
  throw new AppError(
    'INVALID_ARGS',
    'Active remote connection is already bound to a different device. Re-run connect --force to replace it.',
    {
      session: state.session,
      deviceKey: buildConnectionDeviceKey(leased),
      requestedDevice: deviceName,
      reason: CONNECTION_SCOPE_REASONS.device.reason,
    },
  );
}

function applyDeviceScopeSelector(flags: CliFlags, scope: ConnectionDeviceScope): void {
  flags.platform = scope.platform;
  flags.target = scope.target ?? flags.target;
  if (scope.identityFlag === 'udid') flags.udid = scope.id;
  if (scope.identityFlag === 'serial') flags.serial = scope.id;
}

async function resolveSelectedDevice(
  client: AgentDeviceClient,
  flags: CliFlags,
): Promise<DeviceInfo> {
  const devices = await client.devices.list({
    platform: flags.platform,
    target: flags.target,
    device: flags.device,
    udid: flags.udid,
    serial: flags.serial,
    iosSimulatorDeviceSet: flags.iosSimulatorDeviceSet,
    androidDeviceAllowlist: flags.androidDeviceAllowlist,
  });
  return await resolveDevice(
    devices.map((device) => ({
      ...deviceFieldsFromPublicPlatform(device.platform),
      id: device.id,
      name: device.name,
      kind: device.kind,
      target: device.target,
      booted: device.booted,
    })),
    {
      platform: flags.platform,
      target: flags.target,
      deviceName: flags.device,
      udid: flags.udid,
      serial: flags.serial,
    },
  );
}
