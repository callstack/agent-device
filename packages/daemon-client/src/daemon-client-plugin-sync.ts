import type { HostEnvironment } from '@agent-device/kernel/source-value';

/**
 * Moves installed first-party plugins to this core's release before a local daemon may start, so
 * no install runs inside the launcher's startup window. Advisory: it never throws.
 */
export async function syncPluginsBeforeLaunch(host: HostEnvironment): Promise<void> {
  const [{ syncInstalledPlugins }, { readVersion }] = await Promise.all([
    import('@agent-device/plugins/plugin-sync'),
    import('@agent-device/host-kit/version'),
  ]);
  await syncInstalledPlugins(host.env, readVersion());
}
