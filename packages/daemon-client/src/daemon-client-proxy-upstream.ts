import { isProcessAlive } from '@agent-device/host-kit/process';
import { readRegisteredDaemon } from './daemon-client-metadata.ts';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import {
  ensureStartedDaemon,
  resolveClientSettings,
  type DaemonTakeoverNotice,
} from './daemon-client-lifecycle.ts';

export type ProxyUpstreamDaemonOptions = {
  stateDir?: string;
  host: HostEnvironment;
  /** Told when ensuring retires an incompatible daemon; the CLI renders it. */
  onTakeover?: (notice: DaemonTakeoverNotice) => void;
};

export type ProxyUpstreamDaemon = {
  httpPort: number | undefined;
  token: string;
  stateDir: string;
  isCurrent(): Promise<boolean>;
};

export async function ensureProxyUpstreamDaemon(
  options: ProxyUpstreamDaemonOptions,
): Promise<ProxyUpstreamDaemon> {
  // The launch below starts a daemon that uses committed plugins; prepare them first.
  await (await import('@agent-device/plugins/plugin-sync')).prepareInstalledPlugins(options.host);
  // `proxy` owns the local daemon it forwards to: it starts a missing one and may retire a startup
  // contender it cannot use. A client request never takes this path.
  const settings = {
    ...resolveClientSettings(
      {
        session: 'default',
        command: 'proxy',
        positionals: [],
        flags: {
          stateDir: options.stateDir,
          daemonBaseUrl: '',
          daemonTransport: 'http',
          daemonServerMode: 'http',
        },
      },
      undefined,
      options.host,
    ),
    retireIncompatibleContender: true,
    ...(options.onTakeover ? { onTakeover: options.onTakeover } : {}),
  };
  const { info } = await ensureStartedDaemon(settings);
  return {
    httpPort: info.httpPort,
    token: info.token,
    stateDir: settings.paths.baseDir,
    async isCurrent() {
      const current = await readRegisteredDaemon(settings.paths);
      return (
        current !== null &&
        current.pid === info.pid &&
        Boolean(info.processStartTime?.trim()) &&
        current.processStartTime === info.processStartTime &&
        current.httpPort === info.httpPort &&
        current.token === info.token &&
        isProcessAlive(info.pid)
      );
    },
  };
}
