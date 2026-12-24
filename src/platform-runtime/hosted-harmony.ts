import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { AppError } from '@agent-device/kernel/errors';
import {
  getOptionalPlatformPluginDeclaration,
  pluginInstallationHint,
} from '@agent-device/contracts/plugin-installation';
import { readVersion } from '@agent-device/host-kit/version';
import { startInstalledPlatforms } from './installed-platforms.ts';

/** An attachment daemon must never load other store packages that claim this family. */
export async function startHostedHarmony(host: HostEnvironment) {
  const installed = await startInstalledPlatforms(
    host,
    host.env.AGENT_DEVICE_STATE_DIR,
    'harmonyos',
    'managed',
  );
  try {
    const { bindProvider, operations } = installed.platforms.harmony.get();
    if (!bindProvider) {
      const declaration = getOptionalPlatformPluginDeclaration('harmonyos')!;
      throw new AppError(
        'COMMAND_FAILED',
        'Update the HarmonyOS plugin before booking a hosted phone.',
        { package: declaration.package, ...pluginInstallationHint(declaration, readVersion()) },
      );
    }
    return { bindProvider, operations, close: installed.close };
  } catch (error) {
    await installed.close();
    throw error;
  }
}

export async function checkHostedHarmony(host: HostEnvironment) {
  const platform = await startHostedHarmony(host);
  try {
    const check = await platform.operations.toolchainCheck();
    if (check.status !== 'pass')
      throw new AppError('TOOL_MISSING', check.summary, { hint: check.hint });
  } finally {
    await platform.close();
  }
}
