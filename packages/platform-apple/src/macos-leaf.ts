import type {
  MacOsPlatformLeafRegistration,
  MacOsPlatformLeafSelection,
} from '@agent-device/contracts/macos-platform-leaf';
import { missingMacOsPlatformError } from '@agent-device/contracts/plugin-installation';
import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';
import { readVersion } from '@agent-device/host-kit/version';

const MACOS_LEAF_SLOT = Symbol('macOsLeaf');
const macOsLeaf = () =>
  runtimeSlot(MACOS_LEAF_SLOT, (): { selection?: MacOsPlatformLeafSelection } => ({}));

/** Binds this runtime's full platform selection before any family-specific routing (ADR 0034). */
export function bindMacOsLeaf(selection: MacOsPlatformLeafSelection): void {
  macOsLeaf().selection = selection;
}

/** Whether a package holds the macOS leaf, which decides if this host lists its Mac as a device. */
export function isMacOsLeafInstalled(): boolean {
  return macOsLeaf().selection?.active !== undefined;
}

/**
 * The installed macOS leaf. An absent package raises the typed `plugin-not-installed` outcome with
 * the install command; a package that failed to load raises its own error.
 */
export function requireMacOsLeaf(): MacOsPlatformLeafRegistration {
  const { selection } = macOsLeaf();
  if (!selection) throw missingMacOsPlatformError(readVersion());
  return selection.get();
}
