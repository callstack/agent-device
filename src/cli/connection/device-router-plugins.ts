import { AppError } from '@agent-device/kernel/errors';
import type { OptionalPlatform } from '@agent-device/contracts/platform-module';
import {
  DEVICE_ROUTER_PLUGIN_PACKAGE,
  DEVICE_ROUTER_VENDOR_PACKAGES,
  getOptionalPlatformPluginDeclaration,
  pluginPackageSelector,
} from '@agent-device/contracts/plugin-installation';
import { readVersion } from '@agent-device/host-kit/version';
import type { EnvMap } from '@agent-device/kernel/source-value';

/**
 * Keeps the DeviceRouter vendor plugins installed: when one has no selection, it adds the
 * DeviceRouter package. A failed install leaves the connect to continue without the vendors.
 */
export async function ensureDeviceRouterPlugins(
  env: EnvMap,
  write: (text: string) => void,
): Promise<void> {
  await ensurePlugins(env, write, {
    package: DEVICE_ROUTER_PLUGIN_PACKAGE,
    provides: DEVICE_ROUTER_VENDOR_PACKAGES,
    label: 'DeviceRouter vendor plugins',
  });
}

/** Installs a platform plugin that a booking needs. The caller refuses the booking without it. */
export async function ensurePlatformPlugin(
  family: OptionalPlatform,
  env: EnvMap,
  write: (text: string) => void,
): Promise<void> {
  const { package: name, label } = getOptionalPlatformPluginDeclaration(family)!;
  await ensurePlugins(env, write, { package: name, provides: [name], label: `${label} plugin` });
}

/**
 * Adds a package through the store path that `plugins add` uses, unless every plugin it provides has
 * a selection. The store checks again under its lock and stages nothing when another process already
 * added them. A failed install prints the failure code and the manual command.
 */
async function ensurePlugins(
  env: EnvMap,
  write: (text: string) => void,
  wanted: { package: string; provides: readonly string[]; label: string },
): Promise<void> {
  const { changePlugin, pluginsSelected } = await import('@agent-device/plugins/store');
  if (pluginsSelected(env, wanted.provides)) return;
  const coreVersion = readVersion();
  const selector = pluginPackageSelector(wanted, coreVersion);
  write(`Installing ${wanted.label} (${selector})...\n`);
  try {
    await changePlugin('ensure', selector, env, coreVersion);
  } catch (error) {
    write(
      `Could not install the ${wanted.label} (${failureCode(error)}). To add ${wanted.provides.length > 1 ? 'them' : 'it'}, run agent-device plugins add ${selector}\n`,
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
