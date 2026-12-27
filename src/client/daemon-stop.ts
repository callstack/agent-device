import type { DaemonIdentity } from '@agent-device/contracts/client';
import type { DaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import {
  readDaemonStopIdentity,
  readStopCleanupOwner,
} from '@agent-device/daemon-contracts/daemon-registration';
import type { DaemonStopResult } from '@agent-device/daemon-contracts/daemon-stop';
import { stopRecordedDaemon } from '@agent-device/daemon-client';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { createDaemonOwnerCleanup } from '../platform-runtime-daemon-owner-cleanup.ts';

export type LocalDaemonStopResult = DaemonStopResult & {
  /** True when retained-runner cleanup ran for the stopped daemon's lifetime. */
  clean: boolean;
};

/**
 * `daemon stop` and the SDK `stopDaemon`: the shared recorded-daemon stop, then retained-runner
 * cleanup for the lifetime that one record read named.
 */
export async function stopLocalDaemon(input: {
  paths: DaemonPaths;
  host: HostEnvironment;
  clean: boolean;
  expected?: DaemonIdentity;
}): Promise<LocalDaemonStopResult> {
  const { paths, host, clean, expected } = input;
  const record = readDaemonStopIdentity(paths.infoPath);
  const result = await stopRecordedDaemon(record, { paths, host }, { clean, expected });
  const cleanupOwner = readStopCleanupOwner(record);
  const shouldClean =
    clean && cleanupOwner !== null && (result.stopped || result.cleanupConfidence === 'known');
  if (shouldClean) {
    await createDaemonOwnerCleanup(host, result.warnings, result.stopped).cleanup({
      pid: cleanupOwner.pid,
      startTime: cleanupOwner.processStartTime,
    });
  }
  return { ...result, clean: shouldClean && result.stopped };
}
