import {
  bindAppleRunnerHost,
  prewarmAppleRunnerCache as prewarmCache,
  resolveRunnerRequestSignal,
  runnerCommandSurfacePolicy,
  runAppleRunnerCommand as runHostBoundAppleRunnerCommand,
  type AppleRunnerCommandOptions,
  type RunnerCommand,
} from '@agent-device/apple-runner';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { appleRunnerHost } from './runner-host.ts';

/**
 * Composition root for the Apple runner operations: the only module that binds
 * the real host capabilities from `runner-host.ts`, and the module daemon,
 * platform, and CLI consumers import the host-bound operations from, so every
 * such consumer evaluates after the binding. Runner modules must not reach the
 * host while they evaluate: they load before this module binds it. Import types and
 * host-free helpers from the package façade when no host binding is needed.
 */
bindAppleRunnerHost(appleRunnerHost);

export async function prewarmAppleRunnerCache(
  device: DeviceInfo,
  options?: Parameters<typeof prewarmCache>[1],
) {
  const { isNativeOnlyIosSimulator } = await import('../simulator-native-only.ts');
  if (!options?.propagateError && isNativeOnlyIosSimulator(device)) return;
  await prewarmCache(device, options);
}

/**
 * Sends `command` to the runner and records the foreground repair its answer is stamped with, for
 * the command that runs it. Most commands project the answer to a shape with no room for the stamp.
 */
export async function runAppleRunnerCommand(
  device: DeviceInfo,
  command: RunnerCommand,
  options: AppleRunnerCommandOptions = {},
): Promise<Record<string, unknown>> {
  const result = await sendAppleRunnerCommand(device, command, options);
  if (result.targetActivation !== undefined) await recordRunnerRepair(result.targetActivation);
  return result;
}

/** Loads on the first repair, because this module is in the eager closure of the Apple façades. */
async function recordRunnerRepair(stamp: unknown): Promise<void> {
  const [{ logUnmappedPriorState, readTargetActivationFact }, { recordTargetActivation }] =
    await Promise.all([
      import('../target-activation.ts'),
      import('@agent-device/host-kit/target-activation-scope'),
    ]);
  const fact = readTargetActivationFact(stamp, logUnmappedPriorState);
  if (fact) recordTargetActivation(fact);
}

/**
 * A command that resolves a screen names the lit panel for a multi-panel device. The panel probe
 * loads on first use, because this module is in the eager closure of the Apple façades (ADR 0019).
 */
async function sendAppleRunnerCommand(
  device: DeviceInfo,
  command: RunnerCommand,
  options: AppleRunnerCommandOptions,
): Promise<Record<string, unknown>> {
  switch (runnerCommandSurfacePolicy(command)) {
    case 'none':
    case 'resolved-modal':
      return await runHostBoundAppleRunnerCommand(device, command, options);
    case 'app-windows':
    case 'observed-screen':
      break;
  }
  const { nameRunnerRequestLitPanel } = await import('../foldable/runner-panel.ts');
  return await runHostBoundAppleRunnerCommand(
    device,
    await nameRunnerRequestLitPanel(device, command, resolveRunnerRequestSignal(options)),
    options,
  );
}

export {
  assertSafeDerivedCleanup,
  RUNNER_STARTUP_TIMEOUT_MS,
  buildAppleRunnerCacheWithoutDevice,
  createLaunchedAppleRunnerProvider,
  mintRunnerToken,
  runnerListenerEnv,
  RUNNER_XCTESTRUN_CAPTURE_OPTIONS,
  applyXctestRunnerAppIconFromDerivedPath,
  cleanupRunnerLeasesForOwner,
  detachIosRunnerSessionsForShutdown,
  findRunnerXctestrun,
  hasCachedAppleRunnerArtifact,
  hasLiveIosRunnerSession,
  listUsbmuxDeviceUdids,
  notifyIosRunnerAppRelaunched,
  prepareIosRunner,
  prewarmIosRunnerSession,
  readRunnerSessionLiveness,
  readStaleRunnerLease,
  releaseIosRunnerOnClose,
  releaseSpeculativeIosRunnerSessionFor,
  requireCertifiedRunnerCacheArtifacts,
  requireRunnerBuildSettingsMatchBuildLog,
  resolveExistingRunnerProductPaths,
  resolveExpectedRunnerCacheMetadata,
  resolveRunnerAppBundleId,
  resolveRunnerArchBuildSettings,
  resolveRunnerBundleBuildSettings,
  resolveRunnerDerivedOverride,
  resolveRunnerPerformanceBuildSettings,
  resolveRunnerSandboxBuildArgs,
  resolveRunnerSigningBuildSettings,
  runApplePressSeries,
  shouldDeleteRunnerDerivedRootEntry,
  stopAllIosRunnerSessions,
  stopIosRunnerSession,
  verifyLeaseRunnerPidIdentity,
  writeRunnerCacheMetadataForArtifacts,
} from '@agent-device/apple-runner';
