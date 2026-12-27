import type { PrepareAppleRunnerCacheWithoutDevice } from '@agent-device/contracts/command';

/**
 * The host-scoped iOS simulator runner-cache build the daemon's platform-services port asks for
 * (#5510): what `prepare ios-runner --build-only` runs when the request binds no device.
 *
 * The ask reaches the runner engine through platform-apple's runner-operations facade, the
 * composition seam that owns the runner host binding, so the daemon never names the runner package.
 * The facade loads on the first ask: a daemon that serves no device-less cache build evaluates none
 * of the runner engine for this port member.
 */
export const prepareAppleRunnerCacheWithoutDevice: PrepareAppleRunnerCacheWithoutDevice = async (
  input,
) => {
  const { buildAppleRunnerCacheWithoutDevice } =
    await import('@agent-device/platform-apple/runner/operations');
  return await buildAppleRunnerCacheWithoutDevice({
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    logPath: input.logPath,
    verbose: input.verbose,
  });
};
