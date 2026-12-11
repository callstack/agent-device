import { AppError } from '@agent-device/kernel/errors';
import {
  DEVICE_ROUTER_PLUGIN_PACKAGE,
  pluginPackageSelector,
} from '@agent-device/contracts/plugin-installation';
import { readVersion } from '@agent-device/host-kit/version';
import type { EnvMap } from '@agent-device/kernel/source-value';

/**
 * Keeps the DeviceRouter vendor plugins installed: when one has no selection, it adds the
 * DeviceRouter package through the store path that `plugins add` uses. The store checks again under
 * its lock and stages nothing when another process already added them. A failed install prints the
 * failure code and the manual command, and the connect continues without the vendors.
 */
export async function ensureDeviceRouterPlugins(
  env: EnvMap,
  write: (text: string) => void,
): Promise<void> {
  const { changePlugin, deviceRouterVendorsSelected } = await import('@agent-device/plugins/store');
  if (await deviceRouterVendorsSelected(env)) return;
  const coreVersion = readVersion();
  const selector = pluginPackageSelector({ package: DEVICE_ROUTER_PLUGIN_PACKAGE }, coreVersion);
  write(`Installing DeviceRouter vendor plugins (${selector})...\n`);
  try {
    await changePlugin('add', selector, env, coreVersion);
  } catch (error) {
    write(
      `Could not install the DeviceRouter vendor plugins (${failureCode(error)}). To add them, run agent-device plugins add ${selector}\n`,
    );
    return;
  }
  const { forgetPrimedPluginConnections } = await import('@agent-device/plugins/connection');
  forgetPrimedPluginConnections(env);
}

/** The typed cause of a failed install: never its message, which can quote npm's output. */
function failureCode(error: unknown): string {
  if (!(error instanceof AppError)) return 'install_failed';
  const { npmCode, reason } = error.details ?? {};
  return typeof npmCode === 'string' ? npmCode : typeof reason === 'string' ? reason : error.code;
}
