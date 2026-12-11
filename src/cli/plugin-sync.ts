import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { commandSyncsPlugins } from '@agent-device/command-registry/registry';
import { parseRawArgs } from './parser/args.ts';
import { writeStderrBestEffort } from './process-exit.ts';

/**
 * Moves bare first-party plugins to this core's release before a route in this process reads the
 * plugin store, such as the connect preflight. Only a known command whose descriptor allows the
 * sync runs it; help and version never do.
 */
export async function syncPluginsForRun(
  argv: readonly string[],
  host: HostEnvironment,
  version: string,
): Promise<void> {
  if (!syncsPlugins(argv)) return;
  const { syncInstalledPlugins } = await import('@agent-device/plugins/plugin-sync');
  await syncInstalledPlugins(host.env, version, writeStderrBestEffort);
}

function syncsPlugins(argv: readonly string[]): boolean {
  let parsed: ReturnType<typeof parseRawArgs>;
  try {
    parsed = parseRawArgs([...argv]);
  } catch {
    // The ordinary parser reports its own diagnostic.
    return false;
  }
  const { command, flags, positionals } = parsed;
  return (
    command !== null && !flags.help && !flags.version && commandSyncsPlugins(command, positionals)
  );
}
