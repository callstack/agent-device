import {
  isCloudPlatform,
  type AttachmentInput,
  type CloudPlatform,
} from '@agent-device/contracts/hosted-attachment';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import {
  AppError,
  CLOUD_ATTACHMENT_REASONS,
  cloudPluginRequiredError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { lstatIfPresent } from '@agent-device/host-kit/file';
import {
  DEVICE_ROUTER_PLUGIN_PACKAGE,
  pluginInstallCommand,
} from '@agent-device/contracts/plugin-installation';
import { readVersion } from '@agent-device/host-kit/version';
import type { EnvMap, HostEnvironment } from '@agent-device/kernel/source-value';
import type { CloudSessionBinding } from '@agent-device/remote/remote-connection-state';
import {
  CLOUD_CONNECTION_REASONS,
  cloudConnectionDir,
  cloudConnectionUnavailable,
  type ConnectionLocation,
} from './cloud-connection-record.ts';
import {
  attachmentInput,
  type PluginCloudAccept,
  type PluginCloudAttachment,
} from './cloud-attachment-schema.ts';

const CLOUD_PLUGIN_REASONS = {
  // The client could not confirm its attachment daemon stopped.
  daemonStopUnconfirmed: { reason: 'cloud_attachment_daemon_stop_unconfirmed' },
} as const satisfies ReasonTable<'cloud sessions'>;

async function primedPluginConnections(env: EnvMap) {
  const connection = await import('@agent-device/plugins/connection');
  await connection.primePluginConnections(env);
  return connection;
}

/** What a hosted attachment plugin that declares no platforms can attach. */
const DEFAULT_ATTACHMENT_PLATFORMS: readonly CloudPlatform[] = ['ios', 'android'];

/**
 * The `accepts` entries of the installed packages, sorted, that can drive a cloud-booked session on
 * the platform: each declares exactly one provider with hosted attachment support. Publication in a
 * release catalog plays no part. A package that declares `attachMode: 'direct'` asks for the direct
 * attachment.
 */
export async function hostedPluginAccepts(
  env: EnvMap,
  { platform, vendor }: { platform: CloudPlatform; vendor?: string },
): Promise<PluginCloudAccept[]> {
  const connection = await primedPluginConnections(env);
  const installed = connection.hostedAttachmentPackages(env).flatMap((plugin) => {
    const claim = connection.hostedAttachmentClaim(plugin, env);
    if (!claim) return [];
    const { attachMode: mode, platforms = DEFAULT_ATTACHMENT_PLATFORMS } = claim.support;
    return [{ plugin, mode, provider: claim.provider, attaches: platforms.includes(platform) }];
  });
  const wanted = vendor ? installed.filter(({ provider }) => provider === vendor) : installed;
  // An iOS or Android booking can use the remote daemon, which needs no plugin.
  if (
    !DEFAULT_ATTACHMENT_PLATFORMS.includes(platform) &&
    !wanted.some(({ attaches }) => attaches)
  ) {
    const plugins = wanted.map(({ plugin }) => plugin);
    throw platformNotAttachable(platform, plugins, vendor);
  }
  return installed
    .filter(({ attaches }) => attaches)
    .map(({ plugin, mode }) => ({
      kind: 'plugin',
      plugin,
      ...(mode === 'direct' ? { mode } : {}),
    }));
}

/** Refuses a booking whose device no loaded plugin of the wanted vendor could attach. */
function platformNotAttachable(
  platform: CloudPlatform,
  loaded: readonly string[],
  vendor: string | undefined,
): AppError {
  // The router package adds a vendor plugin that is missing.
  const packages = vendor && loaded.length > 0 ? loaded : [...loaded, DEVICE_ROUTER_PLUGIN_PACKAGE];
  const commands = packages.map((name) => pluginInstallCommand({ package: name }, readVersion()));
  return new AppError(
    'COMMAND_FAILED',
    loaded.length > 0
      ? `The installed ${loaded.join(', ')} cannot attach a ${platform} device.`
      : `No loaded provider plugin can attach a ${platform} device.`,
    {
      reason: CLOUD_ATTACHMENT_REASONS.pluginRequired.reason,
      platform,
      packages,
      hint: `Nothing was booked. Run agent-device plugins list to find a plugin that did not load. Install or update the plugin of your provider, then retry: ${commands.join(' or ')}`,
    },
  );
}

/** The attach mode the installed package asks for on a reattach, if any. */
export async function hostedPluginAttachMode(
  plugin: string,
  env: EnvMap,
): Promise<'direct' | undefined> {
  return (await requireHostedPlugin(plugin, env)).support.attachMode === 'direct'
    ? 'direct'
    : undefined;
}

export async function requireHostedPlugin(plugin: string, env: EnvMap) {
  const claim = (await primedPluginConnections(env)).hostedAttachmentClaim(plugin, env);
  if (claim) return claim;
  throw hostedPluginRequiredError(plugin, true);
}

/** The plugin-required refusal, naming the install command that matches this CLI. */
export function hostedPluginRequiredError(plugin: string, booked: boolean): AppError {
  return cloudPluginRequiredError(
    plugin,
    booked,
    pluginInstallCommand({ package: plugin }, readVersion()),
  );
}

/**
 * The provider id, target and assignment that the installed plugin reads from a validated
 * attachment. Core keeps only a hash of the assignment.
 */
export async function inspectHostedAttachment(
  plugin: string,
  input: AttachmentInput,
  env: EnvMap,
): Promise<{ provider: string; target: 'mobile' | 'tv'; assignment: string }> {
  const claim = await requireHostedPlugin(plugin, env);
  const { target, assignment } = claim.support.inspect(input);
  if ((target !== 'mobile' && target !== 'tv') || typeof assignment !== 'string' || !assignment)
    throw new AppError('COMMAND_FAILED', 'The installed plugin returned an invalid attachment.');
  return {
    provider: claim.provider,
    target,
    assignment: createHash('sha256').update(assignment).digest('hex'),
  };
}

/**
 * Checks a saved attachment with the installed plugin's I/O-free `inspect` before a daemon starts.
 * The plugin refuses an attachment it cannot drive with its own typed error and hint.
 */
type HostedPluginClaim = Awaited<ReturnType<typeof requireHostedPlugin>>;

export function inspectSavedPluginAttachment(
  plugin: HostedPluginClaim | undefined,
  attachment: PluginCloudAttachment,
  binding: CloudSessionBinding,
  platform: string | undefined,
): asserts plugin is HostedPluginClaim {
  if (!plugin || !isCloudPlatform(platform))
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  plugin.support.inspect(attachmentInput(attachment, { ...binding, platform }));
}

export function hostedPluginDaemonDir(
  location: ConnectionLocation,
  binding: Pick<CloudSessionBinding, 'generation'>,
): string {
  const key = createHash('sha256').update(binding.generation).digest('hex');
  return path.join(cloudConnectionDir(location), 'daemon-' + key.slice(0, 20));
}

export function hasHostedPluginDaemonRegistration(
  location: ConnectionLocation,
  generation: string,
  host: HostEnvironment,
): boolean {
  const paths = resolveDaemonPaths(hostedPluginDaemonDir(location, { generation }), host);
  try {
    return Boolean(lstatIfPresent(paths.infoPath) || lstatIfPresent(paths.lockPath));
  } catch {
    return true;
  }
}

/** Longer than a daemon's startup after it publishes its registration. */
const PUBLISHED_STARTUP_MS = 60_000;

/**
 * Asks the daemon of another session's expired booking to leave, and never waits for it or forces it:
 * it closes its own leases and claims. Answers whether it is gone, so a later sweep clears the rest.
 */
export async function clearOtherSessionDaemon(
  location: ConnectionLocation,
  generation: string,
  host: HostEnvironment,
): Promise<boolean> {
  const paths = resolveDaemonPaths(hostedPluginDaemonDir(location, { generation }), host);
  const registration = lstatIfPresent(paths.infoPath);
  if (!registration) return !lstatIfPresent(paths.lockPath);
  // A repeated signal ends a daemon that still starts without its cleanup.
  if (Date.now() - registration.mtimeMs < PUBLISHED_STARTUP_MS) return false;
  const { readDaemonStopIdentity, observedDaemonIdentityOfRegistration } =
    await import('@agent-device/daemon-contracts/daemon-registration');
  const expected = { session: location.session, generation };
  const observed = observedDaemonIdentityOfRegistration(
    readDaemonStopIdentity(paths.infoPath, expected),
  );
  if (!observed?.startTime) return false;
  const { requestDaemonExit } = await import('@agent-device/daemon-contracts/daemon-process');
  const exit = await requestDaemonExit({ pid: observed.pid, startTime: observed.startTime });
  if (exit === 'not-running') {
    const { recoverAbandonedDaemonRegistration } =
      await import('@agent-device/daemon-contracts/daemon-registration-owner');
    return (await recoverAbandonedDaemonRegistration({ paths, observed })).status !== 'retained';
  }
  if (exit === 'requested') {
    // A signal carries no reason, so the requester leaves it in the daemon's own log.
    const { withDaemonDiagnosticsScope } =
      await import('@agent-device/daemon-contracts/daemon-diagnostics-scope');
    await withDaemonDiagnosticsScope({ logPath: paths.logPath }, () =>
      emitDiagnostic({ phase: 'daemon_stop_requested', data: { by: 'expired-booking-sweep' } }),
    );
  }
  return false;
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
    if (identity.ownership === 'absent' && lstatIfPresent(paths.lockPath)) {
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
