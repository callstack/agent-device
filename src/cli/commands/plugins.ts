import path from 'node:path';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { readPluginInventory } from '@agent-device/contracts/plugin-inventory';
import {
  isUnusableRecord,
  readDaemonStatus,
} from '@agent-device/daemon-contracts/daemon-registration';
import { AppError } from '@agent-device/kernel/errors';
import { readVersion } from '@agent-device/host-kit/version';
import { addPluginArtifact, changePlugin, listPlugins } from '@agent-device/plugins/store';
import { writeCommandOutput } from './shared.ts';
import type { ClientCommandHandler } from './router-types.ts';

export const pluginsCommand: ClientCommandHandler = async ({ host, positionals, flags }) => {
  const [action = 'list', name, extra] = positionals;
  if (
    extra ||
    !['add', 'update', 'remove', 'list'].includes(action) ||
    (action === 'list' ? name !== undefined : !name)
  ) {
    throw new AppError(
      'INVALID_ARGS',
      'Use plugins list, add <package[@version]|path.tgz>, update <package>, or remove <package>',
    );
  }
  const artifact =
    action === 'add' && name && (path.isAbsolute(name) || /^\.{1,2}[\\/]/.test(name))
      ? await addPluginArtifact(name, host)
      : undefined;
  if (action !== 'list' && !artifact && name) {
    await changePlugin(action as 'add' | 'update' | 'remove', name, host.env, readVersion());
  }
  const plugins = artifact ? [] : await listPlugins(host.env, []);
  const daemon = readDaemonStatus(resolveDaemonPaths(flags.stateDir, host));
  const daemonPlugins = readPluginInventory(daemon.plugins);
  const dormantInDaemon = daemonPlugins.filter((plugin) => plugin.state === 'dormant');
  const failedInDaemon = daemonPlugins.filter(({ state }) => state === 'failed');
  const data = {
    ...(artifact ? { artifact: { ...artifact, compatibility: 'unchecked' } } : { plugins }),
    ...(daemon.state === 'running'
      ? { daemon: { pid: daemon.pid, stateDir: daemon.stateDir, plugins: daemonPlugins } }
      : {}),
    ...(isUnusableRecord(daemon) ? { daemonRecord: daemon.state } : {}),
    restartRequired: action !== 'list',
  };
  await writeCommandOutput(flags, data, () =>
    [
      ...(artifact
        ? [
            `${artifact.name}@${artifact.version}: installed; compatibility unchecked. Run agent-device plugins list.`,
          ]
        : plugins.map((plugin) =>
            plugin.compatible
              ? `${plugin.name}@${plugin.version} (${plugin.provider ?? pluginPlatformLabel(plugin) ?? plugin.backend}${plugin.buildsOnly ? ', builds only' : ''})`
              : plugin.name === undefined
                ? `Plugin config unavailable: ${plugin.error?.message}`
                : `${plugin.name}: unavailable; run plugins update ${plugin.name} or plugins remove ${plugin.name}`,
          )),
      ...(action !== 'list'
        ? ['Restart the local daemon after closing active sessions to use the changed plugin set.']
        : []),
      ...(!artifact && plugins.length === 0 ? ['No provider plugins installed.'] : []),
      ...(isUnusableRecord(daemon)
        ? [
            `The daemon record for ${daemon.stateDir} is ${daemon.state}, so its providers are unknown.`,
          ]
        : []),
      ...dormantInDaemon.map(
        (plugin) =>
          `The running daemon lists ${plugin.package ?? plugin.provider} as dormant (${plugin.dormant.reason}): ${plugin.dormant.message}`,
      ),
      ...failedInDaemon.map(
        (plugin) =>
          `The running daemon did not register ${plugin.package ?? plugin.provider ?? plugin.source}: ${plugin.error?.message}`,
      ),
    ].join('\n'),
  );
  return true;
};

/** A platform claim as the listing names it: the family, with the leaf it narrows to when it has one. */
function pluginPlatformLabel(plugin: { platform?: string; appleOs?: string }): string | undefined {
  return plugin.platform === undefined || plugin.appleOs === undefined
    ? plugin.platform
    : `${plugin.platform} ${plugin.appleOs}`;
}
