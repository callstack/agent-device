import { DAEMON_PROGRESS_CHANNEL_ENV } from '@agent-device/daemon-contracts/daemon-startup-phases';
import { readVersion } from '@agent-device/host-kit/version';
import type { HostEnvironment } from '@agent-device/kernel/source-value';

/**
 * A standalone daemon prepares its own host's plugins before its composition reads the store. A
 * launched or hosted-attachment child uses the committed selections: its launcher prepared them,
 * and an install here would run inside the launcher's startup window.
 */
export async function prepareStandaloneDaemonPlugins(host: HostEnvironment): Promise<void> {
  if (host.env[DAEMON_PROGRESS_CHANNEL_ENV] === '1' || host.env.AGENT_DEVICE_HOSTED_ATTACHMENT)
    return;
  const { prepareInstalledPlugins } = await import('@agent-device/plugins/plugin-sync');
  await prepareInstalledPlugins(host, readVersion());
}
