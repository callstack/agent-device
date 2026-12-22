import { isProcessAlive } from '@agent-device/host-kit/process';
import { daemonRegistrationUnprovenError } from './daemon-lifecycle-errors.ts';
import { resolveDaemonStartupTimeoutMs } from './daemon-client-startup.ts';
import { readRemoteDaemonHealth } from './daemon-client-transport.ts';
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
  assertCurrent(): Promise<void>;
};

export async function ensureProxyUpstreamDaemon(
  options: ProxyUpstreamDaemonOptions,
): Promise<ProxyUpstreamDaemon> {
  // The launch below starts a daemon that uses committed plugins; prepare them first.
  await (await import('@agent-device/plugins/plugin-sync')).prepareInstalledPlugins(options.host);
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
    proxyStartupDeadline: Date.now() + resolveDaemonStartupTimeoutMs(options.host.env),
    ...(options.onTakeover ? { onTakeover: options.onTakeover } : {}),
  };
  const { info } = await ensureStartedDaemon(settings);
  async function isCurrent() {
    const current = await readRegisteredDaemon(settings.paths);
    if (
      !current ||
      !info.httpInstanceId ||
      current.httpInstanceId !== info.httpInstanceId ||
      current.pid !== info.pid ||
      !info.processStartTime?.trim() ||
      current.processStartTime !== info.processStartTime ||
      !info.httpPort ||
      current.httpPort !== info.httpPort ||
      current.token !== info.token ||
      !isProcessAlive(info.pid)
    )
      return false;
    // A local health read sends no credentials. PID and port alone can survive listener shutdown.
    const health = await readRemoteDaemonHealth(current);
    return (
      health.statusCode === 200 &&
      health.service === 'agent-device-daemon' &&
      health.instanceId === info.httpInstanceId
    );
  }
  return {
    httpPort: info.httpPort,
    token: info.token,
    stateDir: settings.paths.baseDir,
    isCurrent,
    async assertCurrent() {
      if (!(await isCurrent())) throw daemonRegistrationUnprovenError(settings.paths);
    },
  };
}
