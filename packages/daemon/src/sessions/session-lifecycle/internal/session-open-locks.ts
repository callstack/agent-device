import type { DeviceInfo } from '@agent-device/kernel/device';
import type { SessionStore } from '../../../core/session-store.ts';

// One lock table per session store, which is to say per daemon runtime. A snapshot-first attach
// takes the same lock as a first open, so the two never both pass the session check for one device.
const firstSessionOpenLocksByStore = new WeakMap<SessionStore, Map<string, Promise<unknown>>>();

export function firstSessionOpenLocks(sessionStore: SessionStore): Map<string, Promise<unknown>> {
  let locks = firstSessionOpenLocksByStore.get(sessionStore);
  if (!locks) {
    locks = new Map();
    firstSessionOpenLocksByStore.set(sessionStore, locks);
  }
  return locks;
}

/**
 * The key first opens serialize on. An app device keys by its host, so a whole-host open and an
 * app device open never both pass the session check (ADR 0035). A web host has no whole-host open,
 * so a web session device keys by itself and web sessions of one host open in parallel (ADR 0037).
 */
export function firstSessionOpenLockKey(device: DeviceInfo): string {
  return device.hostApp?.hostDeviceId ?? device.id;
}
