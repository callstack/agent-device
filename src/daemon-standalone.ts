import type { HostEnvironment } from '@agent-device/kernel/source-value';

/**
 * Prepares a standalone daemon's plugins, then starts it under this home's plugin launch lock.
 * SIGINT or SIGTERM during the preparation stops npm, discards the unpublished stage and skips
 * startup: the result is then undefined.
 */
export async function startStandaloneDaemon<T>(
  host: HostEnvironment,
  start: () => Promise<T>,
): Promise<T | undefined> {
  const { prepareInstalledPlugins, withPluginLaunchLock } =
    await import('@agent-device/plugins/plugin-sync');
  const interrupted = new AbortController();
  const interrupt = () => interrupted.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    await prepareInstalledPlugins(host, { signal: interrupted.signal });
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
  if (interrupted.signal.aborted) return undefined;
  return await withPluginLaunchLock(host.env, start);
}
