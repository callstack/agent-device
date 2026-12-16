import type { AndroidEmulatorLaunchIdentity } from '@agent-device/contracts/device-readiness-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { SessionSurface } from '@agent-device/contracts/session';
import type { CloseBootOwnership, SessionRef, SessionState } from '../../../core/session-state.ts';
import {
  type SessionStore,
  type SessionOpenRequest,
  assertSameOpenOwner,
  requireSessionOpenSlot,
} from '../../../core/session-store.ts';
import type { DeviceClaimSessionOwnership } from '@agent-device/daemon-contracts/device-claims';
import { clearSessionSnapshot } from '../../../execution/session-snapshot.ts';
import { resolvePublicSessionName, resolveSessionScope } from '../../session-routing.ts';

export function requireOpenSessionAdmission(
  req: SessionOpenRequest,
  store: SessionStore,
  ref: SessionRef | undefined,
): void {
  if (ref) {
    store.assertAdmissionOpen(ref.address);
    assertSameOpenOwner(req, store.requireCurrent(ref));
  } else {
    requireSessionOpenSlot(req).assertPublishable();
  }
}

export function publishOpenSession(params: {
  metroForward?: SessionState['metroForward'];
  req: SessionOpenRequest;
  sessionStore: SessionStore;
  sessionName: string;
  existingRef?: SessionRef;
  device: DeviceInfo;
  surface: SessionSurface;
  appBundleId?: string;
  appName?: string;
  /** Whether `appBundleId` came only from a deep link's scheme owner. */
  appFromUrlLookup?: boolean;
  deviceClaim?: DeviceClaimSessionOwnership;
  /** #4162: who owns stopping this device, and what close must say when nobody proved a boot. */
  bootOwnership: CloseBootOwnership;
  androidLaunchIdentity?: AndroidEmulatorLaunchIdentity;
}): SessionRef {
  const {
    req,
    sessionStore: store,
    existingRef,
    device,
    surface,
    appBundleId,
    appName,
    deviceClaim,
    bootOwnership,
  } = params;
  requireOpenSessionAdmission(req, store, existingRef);
  if (existingRef) {
    store.updateOpenDevice(existingRef, device, bootOwnership, params.androidLaunchIdentity);
    const session = store.update(existingRef, (current) => ({
      // Provisional publication leaves the route untouched until launch commits its replacement.
      metroForward: 'metroForward' in params ? params.metroForward : current.metroForward,
      surface,
      appBundleId,
      appName,
      // A targeted open owns the app it opened, so close terminates it again.
      appProvenance: params.appFromUrlLookup ? ('url-lookup' as const) : undefined,
    }));
    if (deviceClaim) session.deviceClaim = deviceClaim;
    clearSessionSnapshot(session);
    return store.refresh(existingRef);
  }
  const draft: SessionState = {
    ...(params.metroForward ? { metroForward: params.metroForward } : {}),
    name: resolvePublicSessionName(req),
    sessionScope: req.internal?.resolvedSessionScope ?? resolveSessionScope(req),
    device,
    surface,
    appBundleId,
    appName,
    ...(params.appFromUrlLookup ? { appProvenance: 'url-lookup' as const } : {}),
    createdAt: Date.now(),
    actions: [],
    deviceClaim,
  };
  const ref = requireSessionOpenSlot(req).publish(draft).current()!;
  // The store decides what each ownership answer records; a fresh draft carries the device already,
  // and 'none' writes nothing but its absence. No second copy of that rule belongs here.
  store.updateOpenDevice(ref, device, bootOwnership, params.androidLaunchIdentity);
  return store.refresh(ref);
}

/**
 * The new session a snapshot-first attach publishes: the snapshot's fresh, unpublished draft, bound
 * here to the proven app with `attached` provenance and the claim the attach took.
 */
export function attachedSessionDraft(
  draft: SessionState,
  appBundleId: string,
  deviceClaim: DeviceClaimSessionOwnership | undefined,
): SessionState {
  draft.appBundleId = appBundleId;
  draft.appProvenance = 'attached';
  if (deviceClaim) draft.deviceClaim = deviceClaim;
  return draft;
}

/**
 * Binds an app the snapshot-first attach proved to an existing app-less session, with the claim the
 * attach took, in one update: the commit of that attach.
 */
export function commitAttachedApp(
  store: SessionStore,
  ref: SessionRef,
  appBundleId: string,
  deviceClaim: DeviceClaimSessionOwnership | undefined,
): SessionState {
  return store.update(ref, (session) => ({
    appBundleId,
    appProvenance: 'attached' as const,
    deviceClaim: deviceClaim ?? session.deviceClaim,
  }));
}
