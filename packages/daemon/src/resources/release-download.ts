import type { DeviceLease, ProviderLeaseRelease } from '@agent-device/contracts/device';
import type { CloudArtifact, CloudArtifactsResult } from '@agent-device/contracts/observability';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import { errorMessage } from '@agent-device/kernel/errors';
import {
  type DownloadableArtifactReader,
  leaseVerifier,
  listDownloadableArtifacts,
  reserveFileOutput,
  settleCommittedFileOutputs,
} from './artifact-tracking.ts';

/**
 * How long a release waits for its download. A full capture of large JSON bodies takes about 10 seconds to
 * redact. The client's `close` request waits 90 seconds in all.
 */
const DOWNLOAD_WRITE_BUDGET_MS = 20_000;

/** Callers that join one release share its outcome, and so its one download. */
const registered = new WeakMap<ProviderLeaseRelease, Promise<ProviderLeaseRelease>>();

/**
 * Registers the file a release left, for a client that cannot read the daemon host's disk, and names its id on
 * the release's cloud artifact. The lease that ended still owns it. A write that fails is reported beside the
 * artifact and never fails the release.
 */
export async function registerReleaseDownload(
  lease: DeviceLease,
  outcome: ProviderLeaseRelease,
): Promise<ProviderLeaseRelease> {
  if (outcome.release !== 'confirmed' || !outcome.download) return outcome;
  const registration = registered.get(outcome) ?? register(lease, outcome, outcome.download);
  registered.set(outcome, registration);
  return await registration;
}

async function register(
  lease: DeviceLease,
  outcome: ProviderLeaseRelease,
  download: NonNullable<ProviderLeaseRelease['download']>,
): Promise<ProviderLeaseRelease> {
  const listed = outcome.provider?.cloudArtifacts;
  if (!listed) return outcome;
  const cloudArtifacts = await writeDownload(lease, download).then(
    (artifactId) => withArtifactId(listed, download.kind, artifactId),
    (error: unknown) => ({
      ...listed,
      message: [listed.message, `No download was prepared: ${errorMessage(error)}`]
        .filter((message) => message !== undefined)
        .join('; '),
    }),
  );
  return { ...outcome, provider: { ...outcome.provider, cloudArtifacts } };
}

async function writeDownload(
  lease: DeviceLease,
  { kind, fileName, write }: NonNullable<ProviderLeaseRelease['download']>,
): Promise<string> {
  const reservation = reserveFileOutput(kind, fileName, {
    lifetimeId: lease.leaseId,
    tenantId: lease.tenantId,
    leaseVerifier: leaseVerifier(lease.leaseId),
  });
  const budget = new AbortController();
  const timer = setTimeout(() => {
    budget.abort(new Error(`it took longer than ${DOWNLOAD_WRITE_BUDGET_MS / 1_000} seconds`));
  }, DOWNLOAD_WRITE_BUDGET_MS);
  try {
    await awaitWithSignal(write(reservation.path, budget.signal), budget.signal);
    const artifact = reservation.commit({ field: 'cloudArtifacts', fileName });
    // Published now, not with the reply: the lease is over, so a lost reply could not ask for the file again.
    settleCommittedFileOutputs([artifact], true);
    return artifact.artifactId;
  } catch (error) {
    reservation.discard();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** A provider's artifacts, with the id of each file that this reader can download from the daemon. */
export async function attachReleaseDownload(
  result: CloudArtifactsResult,
  reader: DownloadableArtifactReader,
  hostEnv: NodeJS.ProcessEnv,
): Promise<CloudArtifactsResult> {
  const kinds = new Set<string>(result.cloudArtifacts.map(({ kind }) => kind));
  const held = (await listDownloadableArtifacts(reader, hostEnv)).find(
    ({ artifactType }) => artifactType !== undefined && kinds.has(artifactType),
  );
  return held?.artifactType ? withArtifactId(result, held.artifactType, held.id) : result;
}

function withArtifactId(
  result: CloudArtifactsResult,
  kind: string,
  artifactId: string,
): CloudArtifactsResult {
  return {
    ...result,
    cloudArtifacts: result.cloudArtifacts.map((artifact): CloudArtifact =>
      artifact.kind === kind && artifact.url ? { ...artifact, artifactId } : artifact,
    ),
  };
}
