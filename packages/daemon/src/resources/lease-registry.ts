import { assertLeaseDeviceKey } from '../core/daemon-policy.ts';
import type { DeviceLease, ProviderLeaseRelease } from '@agent-device/contracts/device';
import {
  LEASE_REASONS,
  leaseProviderRequiringRuntime,
  normalizeLeaseId,
} from '@agent-device/contracts/lease-scope';
import type { HumanControlHold, HumanControlHoldScope } from '@agent-device/contracts/client';
import type { LeaseBackend } from '@agent-device/kernel/contracts';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import {
  ProviderSessionOwnershipRegistry,
  type ProviderSessionOwnership,
} from './provider-session-ownership.ts';
import {
  type AdmissionRequest,
  type ReleaseUnknownReason,
  type AllocateLeaseRequest,
  type HeartbeatLeaseRequest,
  type ReleaseLeaseRequest,
  type LeaseRegistryOptions,
  type NormalizedAllocateLeaseRequest,
  createLeaseTtlResolver,
  normalizeAllocateLeaseRequest,
  normalizeCallerChosenLeaseId,
  createDeviceLease,
  deviceLeaseBusyError,
  DEVICE_LEASE_REASONS,
  hasAllocatedScope,
  normalizeRequiredLeaseId,
  normalizeLeaseAdmissionRequest,
  assertLeaseOwnerScope,
  assertLeaseScopeMatch,
  leaseDeviceBindingKey,
  leaseOwnTtlMs,
  leaseRunBindingKey,
} from './lease-registry-scope.ts';
import { DeviceMutationDrain } from './device/device-mutation-drain.ts';
import {
  type LeaseWorkPass,
  type LeaseWorkWanted,
  LeaseInFlightWorkRegistry,
} from './lease-in-flight-work.ts';
import {
  type HumanControlAuthority,
  type HumanControlHoldInput,
  normalizeHumanControlHoldId,
  parseHumanControlHoldInput,
  cloneHumanControlHold,
  humanControlActiveError,
} from './human-control-contract.ts';

const LEASE_REGISTRY_REASONS = {
  // Every iOS simulator lease slot is taken; retry after another lease is released.
  capacityExceeded: { reason: 'LEASE_CAPACITY_EXCEEDED' },
} as const satisfies ReasonTable<'leases'>;

type LeaseEnd = {
  lease: DeviceLease;
  sessionsSettled: boolean;
  providerRelease: 'pending' | 'retiring' | 'confirmed';
  claimReleaseUnknown?: true;
  providerReleaseUnknown?: ReleaseUnknownReason;
  providerEnded?: true;
  requestRelease?: 'release' | 'close';
  releaseAttempt?: Promise<ProviderLeaseRelease>;
};

function releaseReason(end: LeaseEnd): ReleaseUnknownReason | undefined {
  if (end.claimReleaseUnknown) return 'device-claim-release-unconfirmed';
  if (end.providerRelease === 'pending')
    return end.providerReleaseUnknown ?? 'provider-release-unconfirmed';
  return undefined;
}

function leaseEndBusyError(end: LeaseEnd, lease?: DeviceLease): AppError {
  const reason = releaseReason(end);
  return reason
    ? deviceLeaseBusyError(lease, reason)
    : deviceLeaseBusyError(
        lease,
        undefined,
        end.providerRelease === 'retiring'
          ? DEVICE_LEASE_REASONS.rentalRetirementPending.reason
          : DEVICE_LEASE_REASONS.sessionCleanupPending.reason,
      );
}

type OwnedHumanControlHold = { hold: HumanControlHold; ownerLeaseId?: string };

function requireActiveLease(lease: DeviceLease | undefined): DeviceLease {
  if (lease) return lease;
  throw new AppError('UNAUTHORIZED', 'Lease is not active', {
    reason: LEASE_REASONS.notFound.reason,
  });
}

export class LeaseRegistry {
  private readonly holdsByDevice = new Map<string, Map<string, OwnedHumanControlHold>>();
  private readonly mutations = new DeviceMutationDrain();
  private readonly inFlightWork = new LeaseInFlightWorkRegistry();
  private readonly leases = new Map<string, DeviceLease>();
  private readonly allocating = new Set<string>();
  private readonly ending = new Map<string, LeaseEnd>();
  /**
   * Every id this daemon has given a lease. Provider release retries and provider-session ownership
   * stay keyed by a lease id after the lease ends, so a caller-chosen id must never name one again.
   */
  private readonly issuedLeaseIds = new Set<string>();
  private readonly runBindings = new Map<string, string>();
  private readonly deviceBindings = new Map<string, string>();
  /** The inactivity window the host chose for each lease it allocated; a tenant cannot exceed it. */
  private readonly hostTtlMsByLeaseId = new Map<string, number>();
  private readonly macOsAppTenantIds = new Set<string>();
  private readonly maxActiveSimulatorLeases: number;
  private readonly resolveLeaseTtlMs: ReturnType<typeof createLeaseTtlResolver>;
  private readonly now: () => number;
  private readonly onLeaseExpired?: (
    lease: DeviceLease,
    reason?: 'PROVIDER_INSTANCE_ENDED' | 'LEASE_RELEASED',
  ) => void;
  private readonly onLeaseEnding: LeaseRegistryOptions['onLeaseEnding'];
  private readonly onProviderReleaseConfirmed: LeaseRegistryOptions['onProviderReleaseConfirmed'];
  private readonly onProviderLeasesChanged?: (leases: readonly DeviceLease[]) => void;
  private readonly providerRentals: LeaseRegistryOptions['providerRentals'];
  private readonly providerSessionOwnership: ProviderSessionOwnershipRegistry;

  constructor(options: LeaseRegistryOptions = {}) {
    this.maxActiveSimulatorLeases = Number.isInteger(options.maxActiveSimulatorLeases)
      ? Math.max(0, Number(options.maxActiveSimulatorLeases))
      : 0;
    this.resolveLeaseTtlMs = createLeaseTtlResolver(options);
    this.now = options.now ?? (() => Date.now());
    this.onLeaseExpired = options.onLeaseExpired;
    this.onLeaseEnding = options.onLeaseEnding;
    this.onProviderLeasesChanged = options.onProviderLeasesChanged;
    this.onProviderReleaseConfirmed = options.onProviderReleaseConfirmed;
    this.providerRentals = options.providerRentals;
    this.providerSessionOwnership = new ProviderSessionOwnershipRegistry({
      now: this.now,
      retentionMs: options.providerSessionRetentionMs,
    });
  }

  allocateLease(request: AllocateLeaseRequest, providerAllocating = false): DeviceLease {
    const { chosenLeaseId, normalized, leaseTtlMs } = this.prepareAllocation(request);
    const requestedLease = this.refreshRequestedLease(chosenLeaseId, normalized, leaseTtlMs);
    if (requestedLease) return requestedLease;
    this.assertNoEndingLease(chosenLeaseId);
    if (chosenLeaseId && this.issuedLeaseIds.has(chosenLeaseId)) {
      throw new AppError('INVALID_ARGS', 'Lease id already names a lease this daemon issued.', {
        reason: LEASE_REASONS.idInUse.reason,
        settled: !this.leases.has(chosenLeaseId),
      });
    }
    if (chosenLeaseId) this.providerRentals?.assertLeaseIdAvailable(chosenLeaseId);
    this.assertHumanControlAdmission(normalized);
    this.assertDeviceAvailable(normalized);
    this.assertNoRunBindingLease(normalized);
    this.enforceCapacity(normalized.backend);
    const lease = createDeviceLease(normalized, leaseTtlMs, this.now(), chosenLeaseId);
    if (providerAllocating) {
      this.providerRentals?.reserve(lease);
      this.allocating.add(lease.leaseId);
    }
    this.issueLease(lease);
    return { ...lease };
  }

  /**
   * Host administration: allocates the lease `leaseId` with exactly this scope, or renews it when
   * it already holds this scope. A tenant never reaches this; it is how a host pins the device a
   * client may use, so an existing lease with another scope is refused rather than rewritten.
   */
  putHostLease(leaseId: string, request: AllocateLeaseRequest): DeviceLease {
    const id = normalizeRequiredLeaseId(leaseId);
    const normalized = normalizeAllocateLeaseRequest(request);
    assertLeaseDeviceKey(normalized.deviceKey);
    this.cleanupExpiredLeases();
    const leaseTtlMs = this.resolveLeaseTtlMs(normalized.ttlMs);
    const existing = this.leases.get(id);
    if (existing) {
      if (!hasAllocatedScope(existing, normalized)) {
        throw new AppError('INVALID_ARGS', 'Lease id already names a lease with another scope.', {
          reason: LEASE_REASONS.scopeMismatch.reason,
        });
      }
      this.hostTtlMsByLeaseId.set(id, leaseTtlMs);
      return this.refreshLease(existing, leaseTtlMs);
    }
    this.assertNoEndingLease(id);
    this.assertHumanControlAdmission(normalized);
    this.assertDeviceAvailable(normalized);
    if (normalized.backend === 'macos-app') this.macOsAppTenantIds.add(normalized.tenantId);
    const runBinding = this.runBindings.get(leaseRunBindingKey(normalized));
    if (runBinding) {
      throw new AppError('DEVICE_IN_USE', 'This tenant run already holds a lease for the device.', {
        reason: DEVICE_LEASE_REASONS.busy.reason,
      });
    }
    this.enforceCapacity(normalized.backend);
    const lease = createDeviceLease(normalized, leaseTtlMs, this.now(), id);
    this.issueLease(lease);
    this.hostTtlMsByLeaseId.set(id, leaseTtlMs);
    return { ...lease };
  }

  /**
   * The live lease an allocation gets back when it repeats the `leaseId` it named before, for the
   * same owner: a retry after a lost reply receives the lease it was issued, not a second one. A
   * request naming no device matches whichever device the lease binds, and one naming no `ttlMs`
   * keeps the window the lease already carries.
   */
  renewRequestedLease(request: AllocateLeaseRequest): DeviceLease | undefined {
    const { chosenLeaseId, normalized, leaseTtlMs } = this.prepareAllocation(request);
    return this.refreshRequestedLease(chosenLeaseId, normalized, leaseTtlMs);
  }

  private prepareAllocation(request: AllocateLeaseRequest): {
    chosenLeaseId?: string;
    normalized: NormalizedAllocateLeaseRequest;
    leaseTtlMs: number;
  } {
    const chosenLeaseId =
      request.leaseId === undefined ? undefined : normalizeCallerChosenLeaseId(request.leaseId);
    const normalized = normalizeAllocateLeaseRequest(request);
    this.cleanupExpiredLeases();
    return { chosenLeaseId, normalized, leaseTtlMs: this.resolveLeaseTtlMs(normalized.ttlMs) };
  }

  private refreshRequestedLease(
    chosenLeaseId: string | undefined,
    request: NormalizedAllocateLeaseRequest,
    leaseTtlMs: number,
  ): DeviceLease | undefined {
    const lease = chosenLeaseId === undefined ? undefined : this.leases.get(chosenLeaseId);
    if (!lease) return undefined;
    const scope = { ...request, deviceKey: request.deviceKey ?? lease.deviceKey };
    if (!hasAllocatedScope(lease, scope)) return undefined;
    this.assertHumanControlAdmission(lease);
    if (request.retainOnClose) lease.retainOnClose = true;
    return this.refreshLease(
      lease,
      request.ttlMs === undefined ? leaseOwnTtlMs(lease) : leaseTtlMs,
    );
  }

  private issueLease(lease: DeviceLease): void {
    this.issuedLeaseIds.add(lease.leaseId);
    this.leases.set(lease.leaseId, lease);
    this.bindLease(lease);
    this.reportProviderLeases(lease);
  }

  private reportProviderLeases(changed: DeviceLease): void {
    if (!changed.leaseProvider || !this.onProviderLeasesChanged) return;
    this.onProviderLeasesChanged(
      [
        ...this.leases.values(),
        ...[...this.ending.values()]
          .filter((end) => end.providerRelease !== 'confirmed')
          .map((end) => end.lease),
      ]
        .filter((lease) => lease.leaseProvider)
        .map((lease) => ({ ...lease })),
    );
  }

  /**
   * An allocation that repeats the labels of a live run binding without that binding's lease id
   * claims a lease it cannot prove it owns, so it is refused like any other contention. The lease id
   * is the credential, and labels a caller can guess are not one (#4909). For a device-less live
   * lease, a label that disagrees stays the scope mismatch the daemon already refused. A repeat of a
   * device-keyed binding is busy whatever its client id says.
   */
  private assertNoRunBindingLease(request: NormalizedAllocateLeaseRequest): void {
    const bindingKey = leaseRunBindingKey(request);
    const existingId = this.runBindings.get(bindingKey);
    if (!existingId) return;
    this.assertNoEndingLease(existingId);
    const existingLease = this.leases.get(existingId);
    if (!existingLease) {
      this.runBindings.delete(bindingKey);
      return;
    }
    if (!existingLease.deviceKey) assertLeaseScopeMatch(existingLease, request);
    throw deviceLeaseBusyError(existingLease);
  }

  /**
   * Extends a lease's life. A request naming a `ttlMs` asks for that inactivity window; one naming
   * none renews for the window the lease already carries, the way protected work renews for its
   * existing one (packages/daemon/docs/remote-device-lease-contracts.md). Resolving an absent `ttlMs` to the registry default instead would
   * shorten a lease every time a caller heartbeats without repeating its allocation TTL — which is
   * what an admitted request does, and what expired the lease paying for a device mid-upload (#2946).
   */
  heartbeatLease(request: HeartbeatLeaseRequest): DeviceLease {
    const leaseId = normalizeRequiredLeaseId(request.leaseId);
    this.cleanupExpiredLeases();
    const lease = this.getActiveLease(leaseId);
    return this.refreshLease(lease, this.resolveHeartbeatTtlMs(lease, request));
  }

  private resolveHeartbeatTtlMs(lease: DeviceLease, request: HeartbeatLeaseRequest): number {
    assertLeaseOwnerScope(lease, request);
    assertLeaseScopeMatch(lease, request);
    return request.ttlMs === undefined
      ? leaseOwnTtlMs(lease)
      : this.resolveLeaseTtlMs(request.ttlMs);
  }

  /**
   * Protects a lease while an admitted request works on its device. A lease renews
   * when a request is admitted and never again while that request runs, so without
   * this the slowest command in a session expired the lease that was paying for
   * the device and tore the session down under the client still waiting for it
   * (#2509). Releasing a still-wanted pass renews the lease the way releasing a
   * human-control hold does; a pass whose request was cancelled protects nothing.
   * `wanted` is how the caller reports that its client is still waiting.
   */
  retainLeaseWork(lease: Pick<DeviceLease, 'leaseId'>, wanted: LeaseWorkWanted): LeaseWorkPass {
    const pass = this.inFlightWork.retain(lease.leaseId, wanted);
    return {
      leaseId: pass.leaseId,
      release: () => {
        const renewed = pass.release();
        if (renewed) this.refreshProtectedLease(lease.leaseId, this.now());
        return renewed;
      },
    };
  }

  beginLeaseEnd(
    lease: DeviceLease,
    options: {
      sessionsSettled: boolean;
      providerRelease: LeaseEnd['providerRelease'];
      requestRelease?: LeaseEnd['requestRelease'];
      releasedAt?: number;
    },
  ): boolean {
    const { leaseId } = lease;
    if (this.ending.has(leaseId)) return false;
    const active = this.leases.get(leaseId);
    if (active ? active.createdAt !== lease.createdAt : this.issuedLeaseIds.has(leaseId))
      return false;
    this.ending.set(leaseId, { ...options, lease: active ?? lease });
    this.issuedLeaseIds.add(leaseId);
    this.onLeaseEnding?.(leaseId);
    if (active) {
      this.leases.delete(leaseId);
      this.unbindLease(active, options.releasedAt);
      this.inFlightWork.forget(leaseId);
      this.finishProviderAllocation(leaseId);
      this.reportProviderLeases(active);
    }
    return true;
  }

  providerRentalContext(lease: DeviceLease) {
    return this.providerRentals?.context(lease);
  }

  persistProviderRentalInstance(lease: DeviceLease): void {
    this.providerRentals?.persistPendingInstance(lease);
  }

  finishProviderAllocation(leaseId: string): void {
    this.allocating.delete(leaseId);
  }

  joinProviderRelease(leaseId: string, release: () => Promise<ProviderLeaseRelease>) {
    const end = this.ending.get(leaseId);
    if (!end || end.providerRelease !== 'pending')
      return Promise.resolve<ProviderLeaseRelease>({ release: 'confirmed' });
    return (end.releaseAttempt ??= Promise.resolve()
      .then(release)
      .finally(() => {
        delete end.releaseAttempt;
      }));
  }

  canRetryClose(leaseId: string): boolean {
    return this.ending.get(leaseId)?.requestRelease === 'close';
  }

  isLeaseEndPending(leaseId: string): boolean {
    return this.ending.has(leaseId);
  }

  pendingRequestedLeaseEnds(): DeviceLease[] {
    return [...this.ending.values()]
      .filter((end) => end.requestRelease && end.providerRelease !== 'confirmed')
      .map(({ lease }) => lease);
  }

  retryProviderLeaseEnd(lease: DeviceLease): void {
    this.onLeaseExpired?.(lease, 'LEASE_RELEASED');
  }

  /** Captures a heartbeat's issuance so its end result can also confirm a lease the sweep took. */
  pinProviderLeaseEnd(leaseId: string): () => boolean {
    const lease = this.leases.get(leaseId);
    return () => {
      if (!lease) return false;
      const active = this.leases.get(leaseId) === lease;
      if (active) this.beginLeaseEnd(lease, { sessionsSettled: false, providerRelease: 'pending' });
      const end = this.ending.get(leaseId);
      if (end?.lease === lease) end.providerEnded = true;
      if (active) this.onLeaseExpired?.(lease, 'PROVIDER_INSTANCE_ENDED');
      return active;
    };
  }

  providerInstanceEnded(leaseId: string): boolean {
    return this.ending.get(leaseId)?.providerEnded === true;
  }

  /** Include an authenticated request-initiated end when explicitly retrying release. */
  getLease(request: ReleaseLeaseRequest, explicit = false): DeviceLease | undefined {
    const leaseId = normalizeRequiredLeaseId(request.leaseId);
    this.cleanupExpiredLeases();
    const end = this.ending.get(leaseId);
    const lease =
      this.leases.get(leaseId) ?? (explicit && end?.requestRelease ? end.lease : undefined);
    if (!lease) return undefined;
    assertLeaseOwnerScope(lease, request);
    assertLeaseScopeMatch(lease, request);
    return { ...lease };
  }

  /** Only the authenticated host-admin listener may look up leases without tenant scope. */
  getHostLease(leaseId: string): DeviceLease | undefined {
    this.cleanupExpiredLeases();
    const end = this.ending.get(leaseId);
    return this.leases.get(leaseId) ?? (end?.requestRelease ? end.lease : undefined);
  }

  /** Mirrors close ownership and expiry checks without consuming any lease. */
  inspectLeaseForClose(request: ReleaseLeaseRequest): DeviceLease | undefined {
    const leaseId = normalizeRequiredLeaseId(request.leaseId);
    const lease =
      this.leases.get(leaseId) ??
      (this.canRetryClose(leaseId) ? this.ending.get(leaseId)?.lease : undefined);
    if (
      !lease ||
      (!this.canRetryClose(leaseId) && this.wouldConsumeExpiredLease(lease, this.now()))
    )
      return undefined;
    assertLeaseOwnerScope(lease, request);
    assertLeaseScopeMatch(lease, request);
    return { ...lease };
  }

  assertLeaseAdmission(request: AdmissionRequest): void {
    const scope = normalizeLeaseAdmissionRequest(request);
    this.cleanupExpiredLeases();
    assertLeaseScopeMatch(this.getActiveLease(scope.leaseId), scope);
  }

  inspectCloseRetryAdmission(request: HeartbeatLeaseRequest): DeviceLease | undefined {
    const scope = normalizeLeaseAdmissionRequest(request);
    if (!this.canRetryClose(scope.leaseId)) return undefined;
    return this.inspectLeaseForClose(request);
  }

  /** Checks request admission and renewal without sweeping or refreshing any lease. */
  inspectLeaseAdmission(request: HeartbeatLeaseRequest): DeviceLease {
    return this.checkLeaseAdmission(request).lease;
  }

  private checkLeaseAdmission(request: HeartbeatLeaseRequest): {
    lease: DeviceLease;
    ttlMs: number;
  } {
    const scope = normalizeLeaseAdmissionRequest(request);
    const lease = requireActiveLease(this.inspectActiveLease(scope.leaseId));
    assertLeaseScopeMatch(lease, scope);
    return { lease, ttlMs: this.resolveHeartbeatTtlMs(lease, request) };
  }

  /** Whether this daemon ever allocated `tenantId` a `macos-app` lease, released or not. */
  hasHeldMacOsAppLease(tenantId: string): boolean {
    return this.macOsAppTenantIds.has(tenantId);
  }

  /** Read active backend without sweeping another lease or mutating owner state. */
  inspectLeaseBackend(leaseId: string): LeaseBackend | undefined {
    return this.inspectActiveLease(leaseId)?.backend;
  }

  /** Checks the same issuance after a wait without renewing it. */
  pinActiveLease(leaseId: string): () => boolean {
    const lease = this.leases.get(leaseId);
    return () =>
      this.leases.get(leaseId) === lease && this.inspectActiveLease(leaseId) !== undefined;
  }

  /** Read an active lease without sweeping another lease or mutating owner state. */
  inspectActiveLease(leaseId: string): DeviceLease | undefined {
    const id = normalizeLeaseId(leaseId);
    const lease = id ? this.leases.get(id) : undefined;
    return lease && !this.wouldConsumeExpiredLease(lease, this.now()) ? { ...lease } : undefined;
  }

  /** A provider lease that ended while this daemon ran: the proof a late `artifacts` lookup is checked against. */
  inspectEndedProviderLease(leaseId: string): DeviceLease | undefined {
    this.cleanupExpiredLeases();
    const id = normalizeLeaseId(leaseId);
    const lease = id ? this.providerSessionOwnership.endedLease(id) : undefined;
    return lease && { ...lease };
  }

  /**
   * Whether a `retainOnClose` lease is still inside its own window. A human-control hold or admitted
   * work can keep a past-due lease registered, but only the lease's `expiresAt` bounds how long it
   * keeps an idle daemon alive.
   */
  hasRetainedLeases(): boolean {
    const now = this.now();
    return this.listActiveLeases().some(
      (lease) => lease.retainOnClose === true && lease.expiresAt > now,
    );
  }

  listActiveLeases(): DeviceLease[] {
    this.cleanupExpiredLeases();
    return Array.from(this.leases.values()).map((entry) => ({ ...entry }));
  }

  recordProviderSession(
    lease: Pick<DeviceLease, 'leaseId' | 'tenantId' | 'leaseProvider' | 'expiresAt'>,
    providerSessionId: string,
  ): void {
    this.cleanupExpiredLeases();
    const releasedAt = lease.expiresAt <= this.now() ? lease.expiresAt : undefined;
    this.providerSessionOwnership.record(lease, providerSessionId);
    if (!this.leases.has(lease.leaseId)) {
      this.providerSessionOwnership.markLeaseReleased(lease, releasedAt);
    }
  }

  resolveProviderSession(params: {
    provider?: string;
    providerSessionId?: string;
    tenantId?: string;
  }): ProviderSessionOwnership | undefined {
    this.cleanupExpiredLeases();
    return this.providerSessionOwnership.resolve(params);
  }

  listHumanControlHolds(authority: HumanControlAuthority): HumanControlHold[] {
    this.cleanupExpiredLeases();
    const key =
      authority.kind === 'lease'
        ? leaseDeviceBindingKey(this.requireHumanControlLease(authority.leaseId))
        : undefined;
    const holds = [...this.holdsByDevice.entries()]
      .filter(([deviceKey]) => key === undefined || key === deviceKey)
      .flatMap(([, entries]) =>
        [...entries.values()].map(({ hold }) => cloneHumanControlHold(hold)),
      );
    return holds.sort((left, right) => left.id.localeCompare(right.id));
  }

  async putHumanControlHold(
    authority: HumanControlAuthority,
    rawId: string,
    rawInput: HumanControlHoldInput,
    signal?: AbortSignal,
  ): Promise<HumanControlHold> {
    signal?.throwIfAborted();
    const id = normalizeHumanControlHoldId(rawId);
    const input = parseHumanControlHoldInput(rawInput);
    this.cleanupExpiredLeases();
    const scope = this.resolveHumanControlScope(authority, input);
    const key = leaseDeviceBindingKey(scope)!;
    const existing = this.findHumanControlHold(id);
    if (existing) {
      this.assertHoldAuthority(authority, existing);
      if (leaseDeviceBindingKey(existing.hold.scope) !== key) {
        throw new AppError('INVALID_ARGS', 'Release a hold before changing its device scope.');
      }
    }
    const now = this.now();
    const pending: OwnedHumanControlHold = {
      ...(authority.kind === 'lease' ? { ownerLeaseId: authority.leaseId } : {}),
      hold: {
        id,
        scope,
        state: 'activating',
        ...(input.reason ? { reason: input.reason } : {}),
        createdAt: existing?.hold.createdAt ?? now,
        updatedAt: now,
      },
    };
    const holds = this.holdsByDevice.get(key) ?? new Map<string, OwnedHumanControlHold>();
    const current = existing?.hold.state === 'active' ? existing : pending;
    this.holdsByDevice.set(key, holds);
    holds.set(id, current);
    return await this.activateHumanControlHold(key, pending, current, input.ttlMs, signal);
  }

  private async activateHumanControlHold(
    key: string,
    pending: OwnedHumanControlHold,
    current: OwnedHumanControlHold,
    ttlMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<HumanControlHold> {
    const holds = this.holdsByDevice.get(key)!;
    const { id } = pending.hold;
    try {
      await this.mutations.wait(key, signal);
      signal?.throwIfAborted();
      if (holds.get(id) !== current) {
        throw new AppError(
          'COMMAND_FAILED',
          'Human-control hold changed before activation completed.',
          { holdId: id },
        );
      }
      const activatedAt = this.now();
      pending.hold = {
        ...pending.hold,
        state: 'active',
        updatedAt: activatedAt,
        ...(ttlMs === undefined ? {} : { expiresAt: activatedAt + ttlMs }),
      };
      holds.set(id, pending);
      this.refreshHeldLease(key, activatedAt);
      return cloneHumanControlHold(pending.hold);
    } catch (error) {
      if (holds.get(id) === pending) this.deleteHumanControlHold(key, id);
      throw error;
    }
  }

  removeHumanControlHold(
    authority: HumanControlAuthority,
    rawId: string,
  ): HumanControlHold | undefined {
    const id = normalizeHumanControlHoldId(rawId);
    this.cleanupExpiredLeases();
    const existing = this.findHumanControlHold(id);
    if (!existing) return undefined;
    this.assertHoldAuthority(authority, existing);
    const key = leaseDeviceBindingKey(existing.hold.scope)!;
    this.deleteHumanControlHold(key, id);
    return cloneHumanControlHold(existing.hold);
  }

  private deleteHumanControlHold(key: string, id: string): void {
    const holds = this.holdsByDevice.get(key)!;
    holds.delete(id);
    if (holds.size === 0) {
      this.holdsByDevice.delete(key);
      this.refreshHeldLease(key, this.now());
    }
  }

  assertHumanControlAdmission(
    scope: Pick<DeviceLease, 'backend' | 'leaseProvider' | 'deviceKey'>,
  ): void {
    this.expireHumanControlHolds();
    const key = leaseDeviceBindingKey(scope);
    const entry =
      key === undefined ? undefined : this.holdsByDevice.get(key)?.values().next().value;
    if (entry) throw humanControlActiveError(entry.hold);
  }

  async runDeviceMutation<T>(
    lease: DeviceLease | undefined,
    task: () => Promise<T>,
    mode: 'active' | 'close-retry' = 'active',
  ): Promise<T> {
    if (!lease) return await task();
    if (mode === 'close-retry') {
      const end = this.ending.get(lease.leaseId);
      const closingLease =
        end?.requestRelease === 'close' && end.lease.createdAt === lease.createdAt
          ? end.lease
          : undefined;
      return await this.runLeaseMutation(requireActiveLease(closingLease), task);
    }
    this.cleanupExpiredLeases();
    return await this.runLeaseMutation(this.getActiveLease(lease.leaseId), task);
  }

  private async runLeaseMutation<T>(lease: DeviceLease, task: () => Promise<T>): Promise<T> {
    this.assertHumanControlAdmission(lease);
    return await this.mutations.run(leaseDeviceBindingKey(lease) ?? lease.leaseId, task);
  }

  async awaitDeviceMutations(lease: DeviceLease): Promise<void> {
    await this.mutations.wait(leaseDeviceBindingKey(lease) ?? lease.leaseId);
  }

  private requireHumanControlLease(leaseId: string): DeviceLease & { deviceKey: string } {
    const lease = this.getActiveLease(leaseId);
    if (!lease.deviceKey) {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'Human control requires a device-scoped remote lease.',
      );
    }
    return { ...lease, deviceKey: lease.deviceKey };
  }

  private resolveHumanControlScope(
    authority: HumanControlAuthority,
    input: HumanControlHoldInput,
  ): HumanControlHoldScope {
    if (authority.kind === 'host') {
      if (!input.scope)
        throw new AppError('INVALID_ARGS', 'Host human control requires a lease device scope.');
      return input.scope;
    }
    if (input.scope) {
      throw new AppError(
        'INVALID_ARGS',
        'Lease-owner human control uses the admitted lease device; do not supply scope.',
      );
    }
    const lease = this.requireHumanControlLease(authority.leaseId);
    return {
      backend: lease.backend,
      leaseProvider: lease.leaseProvider,
      deviceKey: lease.deviceKey,
    };
  }

  private assertHoldAuthority(
    authority: HumanControlAuthority,
    entry: OwnedHumanControlHold,
  ): void {
    if (authority.kind === 'host') return;
    const lease = this.requireHumanControlLease(authority.leaseId);
    if (
      entry.ownerLeaseId !== lease.leaseId ||
      leaseDeviceBindingKey(lease) !== leaseDeviceBindingKey(entry.hold.scope)
    ) {
      throw new AppError(
        'UNAUTHORIZED',
        'Human-control hold does not belong to the admitted lease.',
        { reason: LEASE_REASONS.scopeMismatch.reason },
      );
    }
  }

  private findHumanControlHold(id: string): OwnedHumanControlHold | undefined {
    for (const holds of this.holdsByDevice.values()) {
      const entry = holds.get(id);
      if (entry) return entry;
    }
    return undefined;
  }

  /**
   * What keeps a past-due lease alive: a human holding the device, or an admitted
   * request still working on it while its client still wants the result.
   */
  private isLeaseProtected(lease: DeviceLease, now: number): boolean {
    return !this.wouldConsumeExpiredLease(lease, now);
  }

  private wouldConsumeExpiredLease(lease: DeviceLease, now: number): boolean {
    if (lease.expiresAt > now || this.inFlightWork.isDeferred(lease.leaseId)) return false;
    const key = leaseDeviceBindingKey(lease);
    const holds = key ? this.holdsByDevice.get(key) : undefined;
    let releasedAt = 0;
    for (const { hold } of holds?.values() ?? []) {
      if (hold.expiresAt === undefined || hold.expiresAt > now) return false;
      releasedAt = Math.max(releasedAt, hold.expiresAt);
    }
    if (releasedAt === 0) return true;
    const hostTtlMs = this.hostTtlMsByLeaseId.get(lease.leaseId);
    const ttlMs = leaseOwnTtlMs(lease);
    const renewedAt = Math.max(releasedAt, lease.heartbeatAt);
    return renewedAt + (hostTtlMs === undefined ? ttlMs : Math.min(ttlMs, hostTtlMs)) <= now;
  }

  private expireHumanControlHolds(now = this.now()): void {
    for (const [key, holds] of this.holdsByDevice) {
      let releasedAt = 0;
      for (const [id, { hold }] of holds) {
        if (hold.expiresAt === undefined || hold.expiresAt > now) continue;
        releasedAt = Math.max(releasedAt, hold.expiresAt);
        holds.delete(id);
      }
      if (holds.size === 0) {
        this.holdsByDevice.delete(key);
        this.refreshHeldLease(key, releasedAt);
      }
    }
  }

  private refreshHeldLease(key: string, at: number): void {
    this.refreshProtectedLease(this.deviceBindings.get(key), at);
  }

  /**
   * The one rule for a device resource that stops holding a lease: the lease is
   * renewed for its own TTL from the instant the resource let go, never from a
   * later sweep, so work nobody waited for cannot revive an abandoned lease.
   */
  private refreshProtectedLease(leaseId: string | undefined, at: number): void {
    const lease = leaseId ? this.leases.get(leaseId) : undefined;
    if (lease) {
      this.refreshLease(lease, leaseOwnTtlMs(lease), Math.max(at, lease.heartbeatAt));
    }
  }

  consumeExpiredLeases(): DeviceLease[] {
    this.expireHumanControlHolds();
    const now = this.now();
    const expired: DeviceLease[] = [];
    for (const lease of this.leases.values()) {
      if (this.isLeaseProtected(lease, now)) continue;
      this.expireLease(lease);
      expired.push({ ...lease });
    }
    return expired;
  }

  consumeExpiredLease(leaseId: string): DeviceLease | undefined {
    const normalizedLeaseId = normalizeLeaseId(leaseId);
    const now = this.now();
    this.expireHumanControlHolds(now);
    if (!normalizedLeaseId) return undefined;
    const currentLease = this.leases.get(normalizedLeaseId);
    if (!currentLease || this.isLeaseProtected(currentLease, now)) {
      return undefined;
    }
    this.expireLease(currentLease);
    return { ...currentLease };
  }

  private expireLease(lease: DeviceLease): void {
    this.beginLeaseEnd(lease, {
      sessionsSettled: !this.onLeaseExpired,
      providerRelease: leaseProviderRequiringRuntime(lease) ? 'pending' : 'confirmed',
      releasedAt: lease.expiresAt,
    });
    if (this.onLeaseExpired) this.onLeaseExpired(lease);
    else this.confirmLeaseEnd(lease.leaseId, 'providerReleased');
  }

  private cleanupExpiredLeases(): void {
    this.consumeExpiredLeases();
  }

  private enforceCapacity(backend: LeaseBackend): void {
    if (backend !== 'ios-simulator') return;
    if (this.maxActiveSimulatorLeases <= 0) return;
    const activeSimulatorLeases = Array.from(this.leases.values()).filter(
      (lease) => lease.backend === 'ios-simulator',
    ).length;
    if (activeSimulatorLeases < this.maxActiveSimulatorLeases) return;
    throw new AppError('DEVICE_IN_USE', 'No simulator lease capacity available', {
      reason: LEASE_REGISTRY_REASONS.capacityExceeded.reason,
      activeLeases: activeSimulatorLeases,
      maxActiveLeases: this.maxActiveSimulatorLeases,
      backend,
      hint: 'Retry after releasing another simulator lease.',
    });
  }

  private getActiveLease(leaseId: string): DeviceLease {
    return requireActiveLease(this.leases.get(leaseId));
  }

  /** Every renewal route ends here, so a host-pinned lease never outlives the host's window. */
  private refreshLease(lease: DeviceLease, ttlMs: number, now = this.now()): DeviceLease {
    assertLeaseDeviceKey(lease.deviceKey);
    const hostTtlMs = this.hostTtlMsByLeaseId.get(lease.leaseId);
    lease.heartbeatAt = now;
    lease.expiresAt = now + (hostTtlMs === undefined ? ttlMs : Math.min(ttlMs, hostTtlMs));
    this.bindLease(lease);
    return { ...lease };
  }

  private bindLease(lease: DeviceLease): void {
    this.runBindings.set(leaseRunBindingKey(lease), lease.leaseId);
    const deviceBindingKey = leaseDeviceBindingKey(lease);
    if (deviceBindingKey) {
      this.deviceBindings.set(deviceBindingKey, lease.leaseId);
    }
  }

  private unbindLease(lease: DeviceLease, releasedAt = this.now()): void {
    this.hostTtlMsByLeaseId.delete(lease.leaseId);
    this.runBindings.delete(leaseRunBindingKey(lease));
    const deviceBindingKey = leaseDeviceBindingKey(lease);
    if (deviceBindingKey) {
      this.deviceBindings.delete(deviceBindingKey);
    }
    this.providerSessionOwnership.markLeaseReleased(lease, releasedAt);
    this.providerSessionOwnership.recordEndedLease(lease);
  }

  markLeaseReleaseUnknown(leaseId: string, reason: ReleaseUnknownReason): void {
    const end = this.ending.get(leaseId);
    if (!end) return;
    if (reason === 'device-claim-release-unconfirmed') end.claimReleaseUnknown = true;
    else end.providerReleaseUnknown = reason;
  }

  needsProviderRelease(leaseId: string): boolean {
    return this.ending.get(leaseId)?.providerRelease === 'pending';
  }

  isProviderRentalRetirementPending(leaseId: string): boolean {
    return this.ending.get(leaseId)?.providerRelease === 'retiring';
  }

  confirmRequestProviderRelease(lease: DeviceLease): void {
    if (leaseProviderRequiringRuntime(lease) && this.onProviderReleaseConfirmed)
      this.onProviderReleaseConfirmed(lease);
    else this.confirmLeaseEnd(lease.leaseId, 'providerReleased');
  }

  leaseEndRefusal(leaseId: string): AppError | undefined {
    const end = this.ending.get(leaseId);
    return end && leaseEndBusyError(end);
  }

  confirmLeaseEnd(leaseId: string, part: 'sessionsSettled' | 'providerReleased'): boolean {
    const end = this.ending.get(leaseId);
    if (!end) return true;
    if (part === 'providerReleased') {
      if (this.providerRentals?.confirmReleased(end.lease) === false) {
        end.providerRelease = 'retiring';
        return false;
      }
      end.providerRelease = 'confirmed';
      this.reportProviderLeases(end.lease);
    } else {
      end.sessionsSettled = true;
      delete end.claimReleaseUnknown;
    }
    if (!end.sessionsSettled || end.providerRelease !== 'confirmed') return false;
    this.ending.delete(leaseId);
    return true;
  }

  private assertNoEndingLease(leaseId: string | undefined): void {
    const end = leaseId && this.ending.get(leaseId);
    if (end) throw leaseEndBusyError(end, end.lease);
  }

  assertNoEndingOverlap(request: AllocateLeaseRequest | NormalizedAllocateLeaseRequest): void {
    const scope = 'backend' in request ? request : normalizeAllocateLeaseRequest(request);
    for (const end of this.ending.values())
      if (this.overlaps(scope, end.lease)) throw leaseEndBusyError(end, end.lease);
  }

  private overlaps(scope: NormalizedAllocateLeaseRequest, lease: DeviceLease): boolean {
    const key = leaseDeviceBindingKey(scope);
    return (
      (key !== undefined && key === leaseDeviceBindingKey(lease)) ||
      ((!scope.deviceKey || !lease.deviceKey) &&
        leaseRunBindingKey({ ...lease, deviceKey: undefined }) ===
          leaseRunBindingKey({ ...scope, deviceKey: undefined }))
    );
  }

  private assertDeviceAvailable(scope: NormalizedAllocateLeaseRequest): void {
    const deviceBindingKey = leaseDeviceBindingKey(scope);
    this.assertNoEndingOverlap(scope);
    for (const leaseId of this.allocating) {
      const lease = this.leases.get(leaseId);
      if (lease && this.overlaps(scope, lease)) {
        const error = deviceLeaseBusyError(lease);
        error.details = { ...error.details, releaseStatus: 'unknown', allocationPhase: 'creating' };
        throw error;
      }
    }
    if (!deviceBindingKey) return;
    const activeLeaseId = this.deviceBindings.get(deviceBindingKey);
    if (!activeLeaseId) return;
    const activeLease = this.leases.get(activeLeaseId);
    if (!activeLease) {
      this.deviceBindings.delete(deviceBindingKey);
      return;
    }
    throw deviceLeaseBusyError(activeLease);
  }
}
