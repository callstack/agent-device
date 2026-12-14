import { isHandheldAppleSimulator, type DeviceInfo } from '@agent-device/kernel/device';
import { isActiveProviderDevice } from '../core/provider-device-admission.ts';
import { resolveSessionDevice } from '../core/snapshot-session.ts';
import type { SessionState } from '../core/session-state.ts';
import type {
  SnapshotRuntimeRouteParams,
  SnapshotSubject,
} from '../core/snapshot-runtime-binding.ts';
import { isUnleasedLocalClaimRequest } from './session-routing.ts';

/**
 * A direct snapshot's resolved subject, and whether the snapshot-first attach may serve it
 * (#5483). Undefined when the request cannot attach for a reason that needs no resolution; the
 * ordinary capture then resolves its own subject, exactly once. Otherwise the ordinary capture
 * reuses this resolution.
 */
export async function resolveSnapshotFirstSubject(
  params: SnapshotRuntimeRouteParams,
): Promise<Readonly<{ subject: SnapshotSubject; eligible: boolean }> | undefined> {
  const { req, sessionStore, sessionName } = params;
  if (req.command !== 'snapshot' || params.sessionRef || params.resolvedSubject) return undefined;
  if (req.internal?.snapshotObservation || req.internal?.observationOnly === true) return undefined;
  const flags = req.flags ?? {};
  // An observe-only or custom-actions read has its own plan, and a ref scope needs a prior snapshot.
  if (flags.snapshotObserveOnly === true || flags.snapshotCustomActions === true) return undefined;
  if (flags.snapshotScope?.trim().startsWith('@')) return undefined;
  // A leased, tenant or network caller is remote execution: the attach is local-only.
  if (!isUnleasedLocalClaimRequest(req)) return undefined;
  const { ref, session, device } = await resolveSessionDevice(sessionStore, sessionName, req);
  const subject = { ref, device };
  const eligible =
    (!session || isAppLessAppSession(session)) &&
    isEligibleAttachDevice(device) &&
    (await ordinaryCaptureRefuses(params, device));
  return { subject, eligible };
}

export function isAppLessAppSession(session: SessionState): boolean {
  return session.appBundleId === undefined && (session.surface ?? 'app') === 'app';
}

/** A booted local iPhone or iPad simulator, read from the device record and never probed by booting. */
export function isEligibleAttachDevice(device: DeviceInfo): boolean {
  return (
    isHandheldAppleSimulator(device) && device.booted === true && !isActiveProviderDevice(device)
  );
}

/**
 * The attach replaces only the app-session refusal: where the owner serves a capture with no app,
 * the ordinary snapshot answers as it always did.
 */
async function ordinaryCaptureRefuses(
  params: SnapshotRuntimeRouteParams,
  device: DeviceInfo,
): Promise<boolean> {
  if (!params.inspectFacts) return false;
  const facts = await params.inspectFacts(device);
  return facts.operations.captureSnapshotWithoutActiveApp.available === false;
}
