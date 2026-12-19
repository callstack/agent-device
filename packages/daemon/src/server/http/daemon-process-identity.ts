import {
  readProcessIdentityReadAvailability,
  type OwnerIdentity,
  type ProcessIdentityReadUnavailable,
} from '@agent-device/host-kit/process';
import { emitDaemonDiagnostic } from './daemon-startup-diagnostics.ts';

/**
 * The evidence that this daemon's own identity read answered nothing, and its record in
 * daemon.log (#2376). A daemon that cannot read its own birth says so where a client that later
 * fails to prove this daemon's identity can read it: the refusal names the refused read instead
 * of leaving a guess about host load. A host that answers the probe leaves the null birth the
 * unknown evidence it was, and a probe that itself fails leaves no evidence rather than a
 * guessed one.
 */
export async function readDaemonProcessIdentityEvidence(
  identity: OwnerIdentity,
  logPath: string,
): Promise<ProcessIdentityReadUnavailable | undefined> {
  if (identity.startTime !== null) return undefined;
  const availability = await readProcessIdentityReadAvailability(process.pid).catch(
    () => undefined,
  );
  const unavailable = availability?.available ? undefined : availability?.unavailable;
  if (unavailable) {
    await emitDaemonDiagnostic(logPath, 'daemon_process_identity_unavailable', {
      pid: identity.pid,
      ...unavailable,
    }).catch(() => undefined);
  }
  return unavailable;
}