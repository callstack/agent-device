import {
  readPluginInventory,
  type PluginInventoryEntry,
} from '@agent-device/contracts/plugin-inventory';
import { isMacOsAppBackend, type MacOsAppBackend } from '@agent-device/contracts/session';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import {
  isUnusableRecord,
  readDaemonStatus,
  type DaemonStatus,
} from '@agent-device/daemon-contracts/daemon-registration';
import type { DaemonStopResult } from '@agent-device/daemon-contracts/daemon-stop';
import { AppError } from '@agent-device/kernel/errors';
import { writeCommandOutput } from './shared.ts';
import type { ClientCommandHandler } from './router-types.ts';
import { stopLocalDaemon } from '../../client/daemon-stop.ts';

export const daemonCommand: ClientCommandHandler = async ({ positionals, flags, host }) => {
  const subcommand = positionals[0];
  if ((subcommand !== 'stop' && subcommand !== 'status') || positionals.length !== 1) {
    throw new AppError('INVALID_ARGS', 'daemon accepts only: stop, status');
  }
  const paths = resolveDaemonPaths(flags.stateDir, {
    cwd: host.cwd,
    env: host.env,
  });
  if (subcommand === 'status') {
    const status = readDaemonStatus(paths);
    const shown = {
      ...status,
      macOsAppBackend: isMacOsAppBackend(status.macOsAppBackend)
        ? status.macOsAppBackend
        : undefined,
      plugins: readPluginInventory(status.plugins),
    };
    await writeCommandOutput(flags, shown, () => renderDaemonStatus(shown));
    return true;
  }
  const data = await stopLocalDaemon({ paths, host, clean: flags.clean === true });
  await writeCommandOutput(flags, data, () => renderDaemonStop(data, paths.baseDir));
  return true;
};

function renderDaemonStop(
  result: Pick<DaemonStopResult, 'stopped' | 'mode' | 'warnings'> & {
    clean: boolean;
  },
  stateDir: string,
): string {
  const headline = result.stopped
    ? `Daemon stopped (${result.mode}).`
    : `No running daemon for ${stateDir}. A daemon may run under another --state-dir; inspect claims with agent-device device status.`;
  return [headline, result.clean ? 'Retained runner cleanup completed.' : null, ...result.warnings]
    .filter((line): line is string => Boolean(line))
    .join('\n');
}

function renderDaemonStatus(
  status: Omit<DaemonStatus, 'plugins' | 'macOsAppBackend'> & {
    macOsAppBackend: MacOsAppBackend | undefined;
    plugins: readonly PluginInventoryEntry[];
  },
): string {
  if (isUnusableRecord(status)) {
    return `The daemon record for ${status.stateDir} is ${status.state === 'invalid' ? 'not a valid record' : 'unreadable'}, so whether a daemon runs there is unknown.`;
  }
  if (status.state === 'stopped') return `No running daemon for ${status.stateDir}.`;
  const details = [
    `pid ${status.pid}`,
    // An embedded pid belongs to a host process, and an unrecognized owner says the record states an
    // owner this build cannot read; either way, what a stop may do to that pid changes.
    status.ownership === 'embedded'
      ? 'host-owned'
      : status.ownership === 'unknown'
        ? 'owner-not-recognized'
        : null,
    status.version,
    status.transport,
    status.macOsAppBackend ? `macOS app backend ${status.macOsAppBackend}` : null,
  ].filter(Boolean);
  return [
    `Daemon running (${details.join(', ')}) for ${status.stateDir}.`,
    ...(status.plugins.length === 0
      ? ['No providers registered.']
      : [
          'Providers:',
          ...status.plugins.map((plugin) => {
            const origin = plugin.package
              ? `${plugin.package}${plugin.version ? `@${plugin.version}` : ''}`
              : plugin.source;
            const outcome =
              plugin.state === 'active'
                ? plugin.buildsOnly
                  ? 'active, builds only'
                  : 'active'
                : plugin.state === 'dormant'
                  ? `dormant (${plugin.dormant.reason}): ${plugin.dormant.message}`
                  : `failed: ${plugin.error.message}`;
            return `  ${plugin.provider ?? plugin.platform ?? (plugin.backend ? `replay backend ${plugin.backend}` : '(unknown plugin)')} [${plugin.source}] ${origin} - ${outcome}`;
          }),
        ]),
  ].join('\n');
}
