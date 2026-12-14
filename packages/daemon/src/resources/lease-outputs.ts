import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CommittedOutput,
  DeviceLease,
  OutputReservation,
  ProducerOutputKind,
  ProducerOutputs,
} from '@agent-device/contracts/device';
import type { CloudArtifact, CloudArtifactsResult } from '@agent-device/contracts/observability';
import { LEASE_REASONS } from '@agent-device/contracts/lease-scope';
import { AppError } from '@agent-device/kernel/errors';
import type { ArtifactOwner } from '../core/tenant-owned-entry.ts';
import {
  isDownloadableArtifactAvailable,
  leaseOutputPorts,
  leaseVerifier,
  listDownloadableArtifacts,
  listExpiredArtifacts,
  retireDownloadableArtifact,
  trackDownloadableArtifact,
  type DownloadableArtifactReader,
} from './artifact-tracking.ts';

/** Holds provider outputs only. The daemon clears it at every start, because no id survives a restart. */
export function leaseOutputsDir(stateDir: string): string {
  return path.join(stateDir, 'lease-outputs');
}

/** How many snapshots one lease keeps on disk. An `artifacts` read of a network capture commits one. */
export const RETAINED_SNAPSHOTS = 3;
export const SNAPSHOT_LIFETIME_MS = 15 * 60_000;
/** How long after its lease ended a producer can deliver, and how long that delivery downloads. */
export const DELIVERY_LIFETIME_MS = 5 * 60_000;

/**
 * The output port of one lease's producer (ADR 0040 `OutputRegistry`, narrowed to provider files).
 * The daemon chooses every path, and the artifact tracker owns every committed
 * file. The port holds the lease's fence: a snapshot commits only while the lease is active, and
 * after that each reservation delivers once. Each call for one lease returns the same port.
 */
export function leaseProducerOutputs(stateDir: string, lease: DeviceLease): ProducerOutputs {
  const ports = leaseOutputPorts();
  const verifier = leaseVerifier(lease.leaseId);
  const existing = ports.get(verifier);
  if (existing) return existing;
  const port = new LeaseOutputPort(
    leaseOutputsDir(stateDir),
    { tenantId: lease.tenantId, leaseVerifier: verifier },
    () => ports.delete(verifier),
  );
  ports.set(verifier, port);
  return port;
}

type Reservation = { kind: ProducerOutputKind; fileName: string; destination: string };

class LeaseOutputPort implements ProducerOutputs {
  private phase: 'live' | 'lease-ended' | 'closed' = 'live';
  private readonly reservations = new Set<Reservation>();
  private snapshotIds: string[] = [];
  /** Publications run one at a time, so two commits cannot pass the snapshot bound together. */
  private publishing: Promise<unknown> = Promise.resolve();
  private deliveryDeadline: ReturnType<typeof setTimeout> | undefined;
  private readonly outputsDir: string;
  private readonly owner: ArtifactOwner;
  private readonly onClosed: () => void;

  constructor(outputsDir: string, owner: ArtifactOwner, onClosed: () => void) {
    this.outputsDir = outputsDir;
    this.owner = owner;
    this.onClosed = onClosed;
  }

  reserve(kind: ProducerOutputKind, fileName: string): OutputReservation {
    if (this.phase !== 'live') throw leaseEndedError();
    fs.mkdirSync(this.outputsDir, { recursive: true, mode: 0o700 });
    // `mode` applies only to a directory this call creates.
    fs.chmodSync(this.outputsDir, 0o700);
    const destination = path.join(this.outputsDir, `${crypto.randomUUID()}.partial`);
    const reservation: Reservation = { kind, fileName, destination };
    this.reservations.add(reservation);
    return {
      sink: { kind: 'file', destination },
      live: () => this.isLive(reservation),
      commit: async () => await this.publish(reservation, () => this.commitSnapshot(reservation)),
      deliver: async () => await this.publish(reservation, () => this.deliver(reservation)),
      discard: async () => this.finish(reservation),
    };
  }

  endLease(): void {
    if (this.phase !== 'live') return;
    this.phase = 'lease-ended';
    void this.retireSnapshots();
    this.deliveryDeadline = setTimeout(() => this.close(), DELIVERY_LIFETIME_MS);
    this.deliveryDeadline.unref();
    this.closeWhenIdle();
  }

  close(): void {
    if (this.phase === 'closed') return;
    this.phase = 'closed';
    clearTimeout(this.deliveryDeadline);
    void this.retireSnapshots();
    for (const { destination } of this.reservations) fs.rmSync(destination, { force: true });
    this.reservations.clear();
    this.onClosed();
  }

  private isLive(reservation: Reservation): boolean {
    return this.phase === 'live' && this.reservations.has(reservation);
  }

  private async publish(
    reservation: Reservation,
    work: () => Promise<CommittedOutput>,
  ): Promise<CommittedOutput> {
    const published = this.publishing.then(work).catch((error: unknown) => {
      fs.rmSync(reservation.destination, { force: true });
      throw error;
    });
    this.publishing = published.catch(() => undefined);
    return await published;
  }

  private async commitSnapshot(reservation: Reservation): Promise<CommittedOutput> {
    while (this.isLive(reservation) && this.snapshotIds.length >= RETAINED_SNAPSHOTS) {
      await retireDownloadableArtifact(this.snapshotIds.shift()!);
    }
    if (!this.isLive(reservation)) throw leaseEndedError();
    const output = this.register(reservation, SNAPSHOT_LIFETIME_MS);
    this.snapshotIds.push(output.artifactId);
    return output;
  }

  private async deliver(reservation: Reservation): Promise<CommittedOutput> {
    await this.retireSnapshots();
    if (!this.reservations.has(reservation)) throw leaseEndedError();
    const output = this.register(reservation, DELIVERY_LIFETIME_MS);
    this.finish(reservation);
    return output;
  }

  /** Nothing in here waits, so no lease end comes between the caller's check and the registration. */
  private register(reservation: Reservation, lifetimeMs: number): CommittedOutput {
    const { destination, fileName, kind } = reservation;
    assertRegularFile(destination);
    // Each publication takes a file of its own, so a download keeps the snapshot it opened.
    const committedPath = path.join(
      this.outputsDir,
      `${crypto.randomUUID()}${path.extname(fileName)}`,
    );
    fs.renameSync(destination, committedPath);
    const artifactId = trackDownloadableArtifact({
      artifactPath: committedPath,
      owner: this.owner,
      artifactType: kind,
      fileName,
      singleUse: { lifetimeMs },
    });
    return {
      artifactId,
      path: committedPath,
      available: () => isDownloadableArtifactAvailable(artifactId),
    };
  }

  private async retireSnapshots(): Promise<void> {
    await Promise.all(this.snapshotIds.splice(0).map(retireDownloadableArtifact));
  }

  private finish(reservation: Reservation): void {
    fs.rmSync(reservation.destination, { force: true });
    this.reservations.delete(reservation);
    this.closeWhenIdle();
  }

  private closeWhenIdle(): void {
    if (this.phase === 'lease-ended' && this.reservations.size === 0) this.close();
  }
}

function leaseEndedError(): AppError {
  return new AppError('COMMAND_FAILED', 'The lease ended, so its output was not published.', {
    reason: LEASE_REASONS.notFound.reason,
  });
}

function assertRegularFile(destination: string): void {
  if (fs.lstatSync(destination, { throwIfNoEntry: false })?.isFile()) return;
  throw new AppError('COMMAND_FAILED', 'The producer wrote no regular file to its output.');
}

/**
 * What the daemon itself knows of a lease's network HARs, for a provider that keeps no record of
 * the lease any more. Only a reader that presents the producing lease gets an answer.
 */
export async function retainedNetworkArtifacts(
  provider: string,
  reader: DownloadableArtifactReader,
  hostEnv: NodeJS.ProcessEnv,
): Promise<CloudArtifactsResult | undefined> {
  const network = { provider, kind: 'network', name: 'Network traffic (HAR)' } as const;
  const ready = (await listDownloadableArtifacts(reader, hostEnv))
    .filter(({ artifactType }) => artifactType === 'network-har')
    .map(({ id }): CloudArtifact => ({
      ...network,
      artifactId: id,
      extension: 'har',
      contentType: 'application/json',
      availability: 'ready',
    }));
  if (ready.length > 0) return { provider, status: 'ready', cloudArtifacts: ready };
  const expired = listExpiredArtifacts(reader).at(-1);
  if (!expired) return undefined;
  return {
    provider,
    status: 'unavailable',
    message: `Network capture unavailable (${expired.reason})`,
    cloudArtifacts: [
      { ...network, availability: 'unavailable', metadata: { reason: expired.reason } },
    ],
  };
}
