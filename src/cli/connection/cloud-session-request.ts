import type { CliFlags } from '@agent-device/contracts/command';
import type { EnvMap } from '@agent-device/kernel/source-value';
import type { ConnectTimings } from './connect-timings.ts';
import { installedHostedPlugins } from './cloud-plugin-attachment.ts';
import { readCloudSessionRequest, type CloudSessionRequest } from './cloud-session-api.ts';

/** The create request: it offers the remote daemon and the installed hosted-attachment plugins. */
export async function prepareCloudSessionRequest(
  flags: CliFlags,
  host: { env: EnvMap },
  timings: ConnectTimings,
): Promise<CloudSessionRequest> {
  const plugins = await timings.measure('plugins', () => installedHostedPlugins(host.env));
  return readCloudSessionRequest(flags, [
    'agent-device-daemon',
    ...plugins.map((plugin) => ({ kind: 'plugin' as const, plugin })),
  ]);
}
