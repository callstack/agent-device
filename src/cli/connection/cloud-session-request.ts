import type { CliFlags } from '@agent-device/contracts/command';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { ConnectTimings } from './connect-timings.ts';
import { hostedPluginAccepts } from './cloud-plugin-attachment.ts';
import { readCloudSessionRequest, type CloudSessionRequest } from './cloud-session-api.ts';

/** The create request: it offers the remote daemon and the installed hosted-attachment plugins. */
export async function prepareCloudSessionRequest(
  flags: CliFlags,
  host: HostEnvironment,
  timings: ConnectTimings,
): Promise<CloudSessionRequest> {
  const plugins = await timings.measure('plugins', async () => {
    if (flags.platform === 'harmonyos') {
      const { checkHostedHarmony } = await import('../../platform-runtime/hosted-harmony.ts');
      await checkHostedHarmony(host);
    }
    return hostedPluginAccepts(host.env);
  });
  return readCloudSessionRequest(flags, ['agent-device-daemon', ...plugins]);
}
