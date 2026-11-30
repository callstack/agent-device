import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  HOSTED_ATTACHMENT_PLUGINS,
  type HostedAttachmentProvider,
} from '@agent-device/contracts/provider-plugin-catalog';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { EnvMap, HostEnvironment } from '@agent-device/kernel/source-value';
import type { CloudSessionBinding } from '@agent-device/remote/remote-connection-state';
import { cloudConnectionDir, type ConnectionLocation } from './cloud-connection-record.ts';
import type { PluginCloudAttachment } from './cloud-attachment-schema.ts';

const CLOUD_PLUGIN_REASONS = {
  // No compatible Limrun plugin is installed or available for scoped hosted attachments.
  limrunRequired: { reason: 'cloud_limrun_plugin_required' },
  // No compatible ADC plugin is installed or available for scoped hosted attachments.
  adcRequired: { reason: 'cloud_adc_plugin_required' },
  // The client could not confirm its attachment daemon stopped.
  daemonStopUnconfirmed: { reason: 'cloud_attachment_daemon_stop_unconfirmed' },
} as const satisfies ReasonTable<'cloud sessions'>;

const PLUGIN_REQUIREMENTS = {
  limrun: {
    reason: CLOUD_PLUGIN_REASONS.limrunRequired.reason,
    hint: () =>
      'Update the Limrun plugin before using this session, or run agent-device disconnect.',
  },
  adc: {
    reason: CLOUD_PLUGIN_REASONS.adcRequired.reason,
    // @agent-device/adc is not on npm yet, so the hint names the tarball install from the docs.
    hint: () =>
      'Install the ADC plugin: in an agent-device 0.22 checkout run pnpm --filter @agent-device/adc pack, then agent-device plugins add <tarball>, and retry.',
  },
} as const satisfies Record<HostedAttachmentProvider, { reason: string; hint: () => string }>;

/** The credential variables each plugin reads. A bound attachment is their only source. */
const PLUGIN_CREDENTIAL_VARIABLES = {
  limrun: [
    'LIMRUN_API_KEY',
    'LIMRUN_KEEP_ALIVE',
    'LIMRUN_IOS_MODEL',
    'LIMRUN_REGION',
    'LIM_IOS_INSTANCE_URL',
    'LIM_IOS_INSTANCE_TOKEN',
    'LIM_ANDROID_INSTANCE_URL',
    'LIM_ANDROID_INSTANCE_TOKEN',
    'LIM_ANDROID_INSTANCE_ADB_URL',
  ],
  adc: ['ADC_API_KEY', 'ADC_API_URL', 'ADC_ADB_WEBSOCKET_URL', 'ADC_LEASE_TOKEN'],
} as const satisfies Record<HostedAttachmentProvider, readonly string[]>;

async function hasHostedPlugin(provider: HostedAttachmentProvider, env: EnvMap): Promise<boolean> {
  const { primePluginConnections, pluginConnectionCapabilities, pluginConnectionInventory } =
    await import('@agent-device/plugins/connection');
  await primePluginConnections(env);
  const plugin = HOSTED_ATTACHMENT_PLUGINS[provider];
  return (
    pluginConnectionCapabilities(provider, env)?.acceptsHostedAttachment === true &&
    pluginConnectionInventory(env).some(
      (entry) =>
        entry.state === 'active' && entry.provider === provider && entry.package === plugin.package,
    )
  );
}

/** The attachment kinds an installed plugin can drive. */
export async function installedHostedPlugins(env: EnvMap): Promise<HostedAttachmentProvider[]> {
  const installed: HostedAttachmentProvider[] = [];
  for (const provider of Object.keys(HOSTED_ATTACHMENT_PLUGINS) as HostedAttachmentProvider[]) {
    if (await hasHostedPlugin(provider, env)) installed.push(provider);
  }
  return installed;
}

export async function requireHostedPlugin(
  provider: HostedAttachmentProvider,
  env: EnvMap,
): Promise<void> {
  if (await hasHostedPlugin(provider, env)) return;
  const { label, package: name } = HOSTED_ATTACHMENT_PLUGINS[provider];
  const { reason, hint } = PLUGIN_REQUIREMENTS[provider];
  throw new AppError(
    'COMMAND_FAILED',
    `A compatible ${label} plugin is required for this session.`,
    { reason, package: name, hint: hint() },
  );
}

export function hostedPluginDaemonDir(
  location: ConnectionLocation,
  binding: Pick<CloudSessionBinding, 'generation'>,
): string {
  const key = createHash('sha256').update(binding.generation).digest('hex');
  return path.join(cloudConnectionDir(location), 'daemon-' + key.slice(0, 20));
}

/** Removes the caller's own provider credentials from the environment of a hosted attachment. */
export function clearedPluginEnv(provider: HostedAttachmentProvider): NodeJS.ProcessEnv {
  return Object.fromEntries(PLUGIN_CREDENTIAL_VARIABLES[provider].map((name) => [name, undefined]));
}

/** The environment that attaches a plugin to the scoped device of a hosted session. */
export function attachedPluginEnv(attachment: PluginCloudAttachment): NodeJS.ProcessEnv {
  return { ...clearedPluginEnv(attachment.kind), ...attachmentCredentials(attachment) };
}

function attachmentCredentials(attachment: PluginCloudAttachment): NodeJS.ProcessEnv {
  if (attachment.kind === 'adc') {
    return {
      ADC_API_URL: attachment.apiUrl,
      ADC_ADB_WEBSOCKET_URL: attachment.adbWebSocketUrl,
      ADC_LEASE_TOKEN: attachment.token,
    };
  }
  if (attachment.platform === 'ios') {
    return { LIM_IOS_INSTANCE_URL: attachment.apiUrl, LIM_IOS_INSTANCE_TOKEN: attachment.token };
  }
  return {
    LIM_ANDROID_INSTANCE_URL: attachment.apiUrl,
    LIM_ANDROID_INSTANCE_TOKEN: attachment.token,
    LIM_ANDROID_INSTANCE_ADB_URL: attachment.adbWebSocketUrl,
  };
}

export async function stopHostedPluginDaemon(
  location: ConnectionLocation,
  generation: string | undefined,
  host: HostEnvironment,
): Promise<void> {
  if (!generation) return;
  const paths = resolveDaemonPaths(hostedPluginDaemonDir(location, { generation }), host);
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
  } catch (error) {
    const reason = CLOUD_PLUGIN_REASONS.daemonStopUnconfirmed.reason;
    const hint = 'Run agent-device disconnect again to finish closing this session.';
    const failure =
      error instanceof AppError ? error.code : error instanceof Error ? error.name : 'unknown';
    emitDiagnostic({
      level: 'warn',
      phase: reason,
      data: { session: location.session, failure, hint },
    });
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
