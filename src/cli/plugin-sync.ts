import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { canonicalLeaseProvider } from '@agent-device/kernel/contracts';
import { parseRawArgs } from './parser/args.ts';
import { writeStderr } from './process-exit.ts';

// Inspection and cleanup work offline and on any plugin set, so they never wait on a sync.
const SKIPPED_COMMANDS = new Set(['help', 'plugins', 'close', 'disconnect', 'daemon']);

/**
 * Moves bare first-party plugins to this core's release before any route reads the plugin store.
 * Help, version, catalog listings, plugin management and teardown skip it.
 */
export async function syncPluginsForRun(
  argv: readonly string[],
  host: HostEnvironment,
  version: string,
): Promise<void> {
  if (!readsPluginStore(argv)) return;
  const { syncInstalledPlugins } = await import('@agent-device/plugins/plugin-sync');
  await syncInstalledPlugins(host.env, version, writeStderr);
}

function readsPluginStore(argv: readonly string[]): boolean {
  let parsed: ReturnType<typeof parseRawArgs>;
  try {
    parsed = parseRawArgs([...argv]);
  } catch {
    // The ordinary parser reports its own diagnostic.
    return false;
  }
  const { command, flags, positionals } = parsed;
  if (command === null || flags.help || flags.version || SKIPPED_COMMANDS.has(command))
    return false;
  return !(
    command === 'connect' &&
    canonicalLeaseProvider(positionals[0]) === 'cloud' &&
    positionals[1] === 'list'
  );
}
