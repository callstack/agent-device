import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { DaemonOwnerCleanup } from '@agent-device/daemon-contracts/daemon-owner-cleanup';
import { createRuntimeStateHandle } from '@agent-device/host-kit/runtime-slots';

/**
 * Root composition for owner-scoped host cleanup. The CLI names only the neutral service.
 * Platform owners discover and dispose of their own resources.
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
          const { cleanupApksimForOwner } =
            await import('@agent-device/platform-android/device-boot');
          const [apple, android] = await Promise.allSettled([
            cleanupRunnerLeasesForOwner(owner),
            cleanupApksimForOwner(host, { pid: owner.pid, startTime: owner.startTime ?? null }),
          ]);
          if (android.status === 'rejected')
            emitDiagnostic({
              level: 'warn',
              phase: 'apksim_cleanup_failed',
              data: { pid: owner.pid },
            });
          if (apple.status === 'rejected') throw apple.reason;
        });
      } finally {
        state.dispose();
      }
    },
  });
}
