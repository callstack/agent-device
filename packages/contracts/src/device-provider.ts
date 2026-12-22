// The device-provider port.
//
// A provider adapter (`providers/`, `@agent-device/provider-webdriver`) implements these; the daemon calls
// them. Both sides therefore name the same shapes, and since the adapters sit below the
// daemon in the spine, the shapes have to be declared below both — here — rather than
// inside the daemon module that happens to consume them first.

import type { DeviceInfo } from '@agent-device/kernel/device';
import type { LeaseBackend } from '@agent-device/kernel/contracts';
import type { ProviderDeviceInventoryRequest } from './device-inventory.ts';

export type DeviceLease = {
  leaseId: string;
  tenantId: string;
  runId: string;
  backend: LeaseBackend;
  leaseProvider?: string;
  deviceKey?: string;
  clientId?: string;
  retainOnClose?: true;
  createdAt: number;
  heartbeatAt: number;
  expiresAt: number;
};

export type ProviderRentalIdentity = Readonly<{
  reconciliationKey?: string;
  instanceId?: string;
}>;

export type LeaseLifecycleContext = {
  /** Record non-secret provider identifiers before create and when an instance is named. */
  rental?: {
    beforeCreate: (reconciliationKey: string) => void;
    rented: (instanceId: string) => void;
  };
  flags?: Readonly<Record<string, unknown>>;
  initialApp?: string;
  cwd?: string;
  publicNetworkOnly?: boolean;
  /** Request-bound cancellation (explicit cancel or client disconnect). */
  signal?: AbortSignal;
  /**
   * Epoch-ms deadline by which `allocate` must have settled; derived from the
   * same budget as the client's `lease_allocate` envelope, so a provider that
   * fits its remote phases within it is never abandoned by a client first.
   */
  deadline?: number;
  /**
   * The daemon's output port for this lease (ADR 0040 `OutputRegistry`), bound to the lease. A
   * producer reserves a daemon destination before it writes, then commits it to make the file downloadable.
   * Absent when the caller has no daemon to hold outputs.
   */
  outputs?: ProducerOutputs;
};

/** The output kinds a provider can reserve. */
export type ProducerOutputKind = 'network-har';

export type ProducerOutputs = {
  /** Mints a daemon destination for one output. Nothing is downloadable until the reservation commits. */
  reserve(kind: ProducerOutputKind, fileName: string): OutputReservation;
};

export type OutputReservation = {
  /**
   * The private path the producer writes. Each commit takes the file away from it. A producer whose
   * write fails removes what it wrote, and can then write again.
   */
  readonly sink: { kind: 'file'; destination: string };
  /** False once the lease began to end, or this reservation delivered or was discarded. */
  live(): boolean;
  /**
   * Publishes a snapshot of an active lease. Only a request that sends the producing lease downloads it.
   * The daemon keeps the newest few, and the lease's end retires all of them. Rejects, and removes the
   * write, when no regular file is at the destination or the reservation is not live.
   */
  commit(): Promise<CommittedOutput>;
  /**
   * Publishes the reservation's one final output, retires the lease's snapshots, and ends the
   * reservation. It is accepted for a short time after the lease ended, and the output downloads for a
   * short time.
   */
  deliver(): Promise<CommittedOutput>;
  /** Removes an unpublished write and ends the reservation, so nothing publishes through it later. */
  discard(): Promise<void>;
};

export type CommittedOutput = {
  /** The daemon artifact id a client downloads through `/artifacts/<id>`. */
  artifactId: string;
  /** Where the committed file is on the daemon host. */
  path: string;
  /** False once the output was downloaded, expired, or retired, so its id no longer downloads. */
  available(): boolean;
};

export type ProviderLeaseRelease = {
  release: 'confirmed' | 'unknown';
  provider?: Record<string, unknown>;
  error?: unknown;
};

export type LeaseLifecycleProvider = {
  /** Return true only when release or absence of this inherited rental is confirmed. */
  recoverRental?: (
    lease: DeviceLease,
    identity: ProviderRentalIdentity,
    recordInstance: (instanceId: string) => void,
  ) => Promise<boolean>;
  allocate?: (
    lease: DeviceLease,
    context?: LeaseLifecycleContext,
  ) => Promise<Record<string, unknown> | undefined>;
  heartbeat?: (
    lease: DeviceLease,
    context?: LeaseLifecycleContext,
  ) => Promise<Record<string, unknown> | undefined>;
  release?: (
    lease: DeviceLease,
    context?: LeaseLifecycleContext,
  ) => Promise<ProviderLeaseRelease | undefined>;
};

export type DeviceInventoryProvider = (
  request: ProviderDeviceInventoryRequest,
  signal?: AbortSignal,
) => Promise<DeviceInfo[] | null | undefined>;

export type ProviderDeviceInventoryOutcome =
  | Readonly<{ kind: 'declined' }>
  | Readonly<{ kind: 'inventory'; devices: readonly DeviceInfo[] }>;

/** Closed provider-owned inventory source; an empty inventory is authoritative. */
export type ProviderDeviceInventorySource = Readonly<{
  discover(
    request: Readonly<ProviderDeviceInventoryRequest>,
    signal: AbortSignal,
  ): Promise<ProviderDeviceInventoryOutcome>;
}>;

export type ProviderAppCatalogQuery = Readonly<{
  provider: string;
  platform: 'android' | 'ios';
  publicNetworkOnly?: boolean;
}>;

export type ProviderAppCatalogHandler = (
  query: ProviderAppCatalogQuery,
  signal?: AbortSignal,
) => Promise<readonly string[]>;

export type ProviderAppCatalog = Readonly<{
  supports(provider: string): boolean;
  list: ProviderAppCatalogHandler;
}>;
