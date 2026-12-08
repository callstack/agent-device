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
import { AppError } from '@agent-device/kernel/errors';
import { cleanupDownloadableArtifact, trackDownloadableArtifact } from './artifact-tracking.ts';

/**
 * The output port one lease's producer writes through (ADR 0040 `OutputRegistry`, narrowed to provider
 * files). The daemon chooses every path under `outputsDir`, and the lease's tenant is bound when the port
 * is made, so a producer can neither name a host file nor publish to another tenant.
 */
export function createLeaseProducerOutputs(
  outputsDir: string,
  lease: DeviceLease,
): ProducerOutputs {
  return {
    reserve: (kind, fileName) => reserveOutput(outputsDir, lease.tenantId, kind, fileName),
  };
}

function reserveOutput(
  outputsDir: string,
  tenantId: string,
  kind: ProducerOutputKind,
  fileName: string,
): OutputReservation {
  fs.mkdirSync(outputsDir, { recursive: true, mode: 0o700 });
  // `mode` applies only to a directory this call creates.
  fs.chmodSync(outputsDir, 0o700);
  const destination = path.join(outputsDir, `${crypto.randomUUID()}.partial`);
  let committedId: string | undefined;
  return {
    sink: { kind: 'file', destination },
    commit: async (): Promise<CommittedOutput> => {
      await assertRegularFile(destination);
      // Each commit moves the write to a file of its own, so a download in flight keeps streaming the
      // snapshot it opened while the producer writes the next one.
      const committedPath = path.join(
        outputsDir,
        `${crypto.randomUUID()}${path.extname(fileName)}`,
      );
      await fs.promises.rename(destination, committedPath);
      const artifactId = trackDownloadableArtifact({
        artifactPath: committedPath,
        tenantId,
        artifactType: kind,
        fileName,
      });
      // The tracker defers this cleanup until downloads of the superseded snapshot settle.
      if (committedId !== undefined) cleanupDownloadableArtifact(committedId);
      committedId = artifactId;
      return { artifactId, path: committedPath };
    },
    discard: async () => {
      await fs.promises.rm(destination, { force: true });
    },
  };
}

async function assertRegularFile(destination: string): Promise<void> {
  const stat = await fs.promises.lstat(destination).catch(() => undefined);
  if (stat?.isFile()) return;
  throw new AppError(
    'COMMAND_FAILED',
    stat
      ? 'The output destination is not a regular file, so it was not committed.'
      : 'Nothing was written to the output destination, so it was not committed.',
  );
}
