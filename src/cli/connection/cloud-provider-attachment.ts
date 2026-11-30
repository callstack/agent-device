import { createHash } from 'node:crypto';
import path from 'node:path';
import { HOSTED_DEVICE_PLUGINS } from '@agent-device/contracts/provider-plugin-catalog';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { EnvMap, HostEnvironment } from '@agent-device/kernel/source-value';
import type { CloudSessionBinding } from '@agent-device/remote/remote-connection-state';
import { cloudConnectionDir, type ConnectionLocation } from './cloud-connection-record.ts';
import type { CloudAttachment } from './cloud-attachment-schema.ts';

type HostedProvider = keyof typeof HOSTED_DEVICE_PLUGINS;

const CLOUD_PROVIDER_REASONS = {
  // No compatible Limrun plugin is installed or available for scoped hosted attachments.
  limrun: { reason: 'cloud_limrun_plugin_required' },
  // The ADC plugin cannot drive a Router-issued lease.
  adc: { reason: 'cloud_adc_plugin_required' },
  // The client could not confirm its attachment daemon stopped.
  daemonStopUnconfirmed: { reason: 'cloud_attachment_daemon_stop_unconfirmed' },
} as const satisfies ReasonTable<'cloud sessions'>;

export async function hostedAttachmentTransports(env: EnvMap): Promise<CloudAttachment['kind'][]> {
  const { primePluginConnections, pluginConnectionCapabilities, pluginConnectionInventory } =
    await import('@agent-device/plugins/connection');
  await primePluginConnections(env);
  const accepts: CloudAttachment['kind'][] = ['agent-device-daemon'];
  const inventory = pluginConnectionInventory(env);
  for (const id of ['limrun', 'adc'] as const) {
    const active = inventory.some(
      (entry) =>
        entry.state === 'active' &&
        entry.provider === id &&
        entry.package === HOSTED_DEVICE_PLUGINS[id].package,
    );
    if (active && pluginConnectionCapabilities(id, env)?.acceptsHostedAttachment) accepts.push(id);
  }
  return accepts;
}

export async function requireHostedPlugin(env: EnvMap, provider: HostedProvider): Promise<void> {
  const available = await hostedAttachmentTransports(env);
  assertHostedPlugin(available, provider);
}

export function assertHostedPlugin(
  available: readonly CloudAttachment['kind'][],
  provider: HostedProvider,
): void {
  if (available.includes(provider)) return;
  const label = HOSTED_DEVICE_PLUGINS[provider].label;
  throw new AppError(
    'COMMAND_FAILED',
    `A compatible ${label} plugin is required for this session.`,
    {
      reason: CLOUD_PROVIDER_REASONS[provider].reason,
      hint: `Install or update the ${label} plugin before using this session, or run agent-device disconnect.`,
    },
  );
}

export function hostedProviderDaemonDir(
  location: ConnectionLocation,
  binding: Pick<CloudSessionBinding, 'generation'>,
): string {
  const key = createHash('sha256').update(binding.generation).digest('hex');
  return path.join(cloudConnectionDir(location), 'daemon-' + key.slice(0, 20));
}

export function hostedProviderEnv(
  attachment?: Exclude<CloudAttachment, { kind: 'agent-device-daemon' }>,
  deadline?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ADC_API_URL: undefined,
    ADC_API_KEY: undefined,
    ADC_LEASE_TOKEN: undefined,
    ADC_ADB_WEBSOCKET_URL: undefined,
    ADC_HOSTED_ATTACHMENT_DEADLINE: undefined,
    LIMRUN_HOSTED_ATTACHMENT_DEADLINE: undefined,
    LIMRUN_API_KEY: undefined,
    LIMRUN_KEEP_ALIVE: undefined,
    LIMRUN_IOS_MODEL: undefined,
    LIMRUN_REGION: undefined,
    LIM_IOS_INSTANCE_URL: undefined,
    LIM_IOS_INSTANCE_TOKEN: undefined,
    LIM_ANDROID_INSTANCE_URL: undefined,
    LIM_ANDROID_INSTANCE_TOKEN: undefined,
    LIM_ANDROID_INSTANCE_ADB_URL: undefined,
  };
  if (attachment?.kind === 'adc') {
    env.ADC_API_URL = attachment.apiUrl;
    env.ADC_ADB_WEBSOCKET_URL = attachment.adbWebSocketUrl;
    env.ADC_LEASE_TOKEN = attachment.token;
    env.ADC_HOSTED_ATTACHMENT_DEADLINE = deadline;
    return env;
  }
  if (attachment) env.LIMRUN_HOSTED_ATTACHMENT_DEADLINE = deadline;
  if (attachment?.platform === 'ios') {
    env.LIM_IOS_INSTANCE_URL = attachment.apiUrl;
    env.LIM_IOS_INSTANCE_TOKEN = attachment.token;
  } else if (attachment?.platform === 'android') {
    env.LIM_ANDROID_INSTANCE_URL = attachment.apiUrl;
    env.LIM_ANDROID_INSTANCE_TOKEN = attachment.token;
    env.LIM_ANDROID_INSTANCE_ADB_URL = attachment.adbWebSocketUrl;
  }
  return env;
}

export async function stopHostedProviderDaemon(
  location: ConnectionLocation,
  generation: string | undefined,
  host: HostEnvironment,
): Promise<void> {
  if (!generation) return;
  const paths = resolveDaemonPaths(hostedProviderDaemonDir(location, { generation }), host);
  try {
    const { stopRecordedDaemon } = await import('@agent-device/daemon-client');
    const { readDaemonStopIdentity } =
      await import('@agent-device/daemon-contracts/daemon-registration');
    const expected = { session: location.session, generation };
    let identity = readDaemonStopIdentity(paths.infoPath, expected);
    if (
      identity.ownership === 'absent' &&
      (await import('@agent-device/host-kit/file')).lstatIfPresent(paths.lockPath)
    ) {
      const { recoverAbandonedDaemonRegistration } =
        await import('@agent-device/daemon-contracts/daemon-registration-owner');
      const retirement = await recoverAbandonedDaemonRegistration({ paths, observed: null });
      identity = readDaemonStopIdentity(paths.infoPath, expected);
      if (identity.ownership === 'absent' && retirement.status !== 'absent')
        throw new Error('Hosted daemon startup ownership is unresolved.');
    }
    if (identity.ownership === 'unreadable')
      throw new Error('Hosted daemon registration is unverified.');
    if (identity.ownership !== 'absent') await stopRecordedDaemon(identity, { paths, host });
  } catch {
    const reason = CLOUD_PROVIDER_REASONS.daemonStopUnconfirmed.reason;
    const hint = 'Run agent-device disconnect again to finish closing this session.';
    emitDiagnostic({ level: 'warn', phase: reason, data: { session: location.session, hint } });
    throw new AppError(
      'COMMAND_FAILED',
      'Could not confirm the hosted attachment daemon stopped.',
      {
        reason,
        hint,
      },
    );
  }
}
