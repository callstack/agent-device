import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { DaemonOwnerCleanup } from '@agent-device/daemon-contracts/daemon-owner-cleanup';
import { createRuntimeStateHandle } from '@agent-device/host-kit/runtime-slots';

/**
 * Root composition for owner-scoped host cleanup. The CLI names only the neutral service; Apple
 * runner lease discovery and process disposal stay behind the platform composition boundary.
 * `host` is the calling client's host; lease discovery reads runner configuration from it. Each
 * cleanup binds that host in a runtime state of its own, so two cleanups in one process never read
 * each other's host (#3794).
 */
export function createDaemonOwnerCleanup(host: HostEnvironment): DaemonOwnerCleanup {
  return Object.freeze({
    cleanup: async (owner) => {
      const state = createRuntimeStateHandle();
      try {
        await state.run(async () => {
          const { setAppleRunnerHostEnvironment } =
            await import('@agent-device/platform-apple/runner-owner');
          setAppleRunnerHostEnvironment(host);
          const { cleanupRunnerLeasesForOwner } =
            await import('@agent-device/platform-apple/runner/operations');
          await cleanupRunnerLeasesForOwner(owner);
        });
      } finally {
        state.dispose();
      }
    },
  });
}
