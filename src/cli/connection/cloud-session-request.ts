import type { CliFlags } from '@agent-device/contracts/command';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { ConnectTimings } from './connect-timings.ts';
import { writeStderr } from '../process-exit.ts';
import { hostedPluginAccepts } from './cloud-plugin-attachment.ts';
import {
  assertCloudPlatform,
  readCloudSessionRequest,
  type CloudSessionRequest,
} from './cloud-session-api.ts';
import { ensurePlatformPlugin } from './device-router-plugins.ts';

/** The create request: it offers the remote daemon and the installed hosted-attachment plugins. */
export async function prepareCloudSessionRequest(
  flags: CliFlags,
  host: HostEnvironment,
  timings: ConnectTimings,
): Promise<CloudSessionRequest> {
  const { platform } = flags;
  assertCloudPlatform(platform);
  const plugins = await timings.measure('plugins', async () => {
    const accepts = await hostedPluginAccepts(host.env, { platform, vendor: flags.vendor?.trim() });
    if (platform === 'harmonyos') {
      await ensurePlatformPlugin(platform, host.env, writeStderr);
      const { checkHostedHarmony } = await import('../../platform-runtime/hosted-harmony.ts');
      await checkHostedHarmony(host);
    }
    return accepts;
  });
  return readCloudSessionRequest(flags, ['agent-device-daemon', ...plugins]);
}
