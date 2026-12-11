import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { commandSyncsPlugins } from '@agent-device/command-registry/registry';
import { readVersion } from '@agent-device/host-kit/version';
import { writeStderrBestEffort } from './process-exit.ts';

/**
 * Prepares this run's installed plugins before a route reads the plugin store, when the command's
 * descriptor allows it. One run prepares once, whichever route asks first.
 */
export async function prepareRunPlugins(
  command: string,
  positionals: readonly string[],
  host: HostEnvironment,
): Promise<void> {
  if (!commandSyncsPlugins(command, positionals)) return;
  const { prepareInstalledPlugins } = await import('@agent-device/plugins/plugin-sync');
  await prepareInstalledPlugins(host, readVersion(), writeStderrBestEffort);
}
