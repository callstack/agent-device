import type { DaemonIdentity } from '@agent-device/contracts/client';
import type { DaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import {
  readDaemonStopIdentity,
  readStopCleanupOwner,
  type DaemonStopIdentity,
} from '@agent-device/daemon-contracts/daemon-registration';
import { ownerRefusal, type DaemonStopResult } from '@agent-device/daemon-contracts/daemon-stop';
import { stopRecordedDaemon } from '@agent-device/daemon-client';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { createDaemonOwnerCleanup } from './platform-runtime-daemon-owner-cleanup.ts';

export type LocalDaemonStopResult = DaemonStopResult & {
  /** True when retained-runner cleanup ran for the stopped daemon's lifetime. */
  clean: boolean;
};

/**
 * Stops the detached daemon on a state directory: `daemon stop` and the SDK `stopDaemon` both call
 * this. One read of the record decides every route, so routing, retirement, and a `clean` walk judge
 * the same record rather than three snapshots of a file another process may be rewriting.
 *
 * With `expected`, only that daemon lifetime is stopped. A record naming any other lifetime is a
 * successor, or no daemon at all, and is left alone: the result reports `not-running` with a warning.
 */
export async function stopLocalDaemon(input: {
  paths: DaemonPaths;
  host: HostEnvironment;
  clean: boolean;
  expected?: DaemonIdentity;
}): Promise<LocalDaemonStopResult> {
  const { paths, host, clean, expected } = input;
  if (expected && expected.processStartTime === undefined) {
    throw connectionLifetimeUnknownError(paths, expected);
  }
  const record = readDaemonStopIdentity(paths.infoPath);
  // An unreadable record names no lifetime to compare; the stop below refuses it with its own reason.
  if (expected && record.ownership !== 'unreadable' && !namesLifetime(record, expected)) {
    return successorLeftAlone(record, expected, paths);
  }
  // Cleanup may walk only a detached daemon's process tree; a host may own unrelated work.
  if (clean && record.ownership !== 'absent' && record.ownership !== 'detached') {
    throw daemonCleanRefusedForUnprovenOwner(paths, record);
  }
  const result = await stopRecordedDaemon(record, { paths, host });
  const cleanupOwner = readStopCleanupOwner(record);
  const shouldClean = clean && cleanupOwner !== null && result.stopped;
  if (shouldClean) {
    await createDaemonOwnerCleanup(host).cleanup({
      pid: cleanupOwner.pid,
      startTime: cleanupOwner.processStartTime,
    });
  }
  return { ...result, clean: shouldClean };
}

/** A pid alone cannot tell a lifetime from its successor, so both the pid and start time must match. */
function namesLifetime(record: DaemonStopIdentity, expected: DaemonIdentity): boolean {
  return (
    record.identity !== null &&
    record.identity.pid === expected.pid &&
    record.identity.startTime === expected.processStartTime
  );
}

/** The expected daemon no longer owns the record, so nothing was signaled and nothing was cleaned. */
function successorLeftAlone(
  record: DaemonStopIdentity,
  expected: DaemonIdentity,
  paths: DaemonPaths,
): LocalDaemonStopResult {
  const registered =
    record.identity === null
      ? 'No daemon is registered there now.'
      : `The daemon registered there now (pid ${record.identity.pid}) was left alone.`;
  return {
    stopped: false,
    mode: 'not-running',
    cleanupConfidence: 'known',
    claimsReleased: [],
    claimsOrphaned: [],
    claimsSuperseded: [],
    claimsUnattributable: [],
    providerReleases: { status: 'completed', released: [], pending: [] },
    warnings: [
      `The daemon this connection named (pid ${expected.pid}) no longer owns ${paths.baseDir}. ${registered}`,
    ],
    clean: false,
  };
}

// Why a stop refuses before it judges the record.
const DAEMON_STOP_REFUSAL_REASONS = {
  // The record does not prove the process is a daemon of its own, so its process tree may be someone else's work.
  ownerUnproven: { reason: 'daemon-clean-not-detached' },
  // The connection names no process start time, so its daemon cannot be told from a successor on the same pid.
  connectionLifetimeUnknown: { reason: 'daemon-connection-lifetime-unknown' },
} as const satisfies ReasonTable<'daemon lifecycle'>;

/** Refuses a stop for a connection whose daemon lifetime cannot be matched against the record. */
function connectionLifetimeUnknownError(paths: DaemonPaths, expected: DaemonIdentity): AppError {
  return new AppError(
    'INVALID_ARGS',
    'The connection names no daemon process start time, so the daemon it started cannot be identified.',
    {
      reason: DAEMON_STOP_REFUSAL_REASONS.connectionLifetimeUnknown.reason,
      stateDir: paths.baseDir,
      daemon: expected,
      hint: 'Pass the connection ensureDaemon returned, unchanged. Nothing was signaled.',
    },
  );
}

/** Refuses process-tree cleanup unless the record proves detached ownership. */
function daemonCleanRefusedForUnprovenOwner(
  paths: DaemonPaths,
  record: DaemonStopIdentity,
): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'This daemon record does not prove the process is a daemon of its own, so its retained-runner cleanup cannot be run from here.',
    {
      reason: DAEMON_STOP_REFUSAL_REASONS.ownerUnproven.reason,
      stateDir: paths.baseDir,
      ownership: record.ownership,
      hint: daemonCleanRefusalHint(paths, record),
    },
  );
}

/**
 * Directs host-owned and unrecognized records to their owner's remedy. Only a registration whose
 * host has provably exited can be retired by a plain stop. Unreadable records need repair first.
 */
function daemonCleanRefusalHint(paths: DaemonPaths, record: DaemonStopIdentity): string {
  if (record.ownership === 'unreadable') {
    return `Nothing was signaled. Check what owns that process, then repair the record: stop it by its own means and remove ${shellQuoteIfNeeded(`${paths.baseDir}/daemon.json`)} so a daemon can register again.`;
  }
  return ownerRefusal(
    record.ownership === 'embedded' ? 'embedded-owner' : 'owner-unproven',
    record.identity?.pid,
  ).hint;
}
