import type { HostEnvironment } from '@agent-device/kernel/source-value';

/**
 * Prepares this host's installed plugins for its core before a local daemon may start, so no
 * install runs inside a launcher's startup window. Advisory: it never rejects.
 */
export async function preparePluginsBeforeLaunch(host: HostEnvironment): Promise<void> {
  const [{ prepareInstalledPlugins }, { readVersion }] = await Promise.all([
    import('@agent-device/plugins/plugin-sync'),
    import('@agent-device/host-kit/version'),
  ]);
  await prepareInstalledPlugins(host, readVersion());
}
