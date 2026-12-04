import path from 'node:path';
import { AppError, errorMessage } from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { resolveRemoteAuthForCli } from '../auth-session.ts';
import { parseCloudEndpoint } from '../cloud-origin.ts';
import type { CliFlags } from '@agent-device/contracts/command';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import {
  type CloudConnectionRecord,
  type ConnectionLocation,
  type ProxyFrontAttachment,
  CLOUD_CONNECTION_REASONS,
  cleanExpiredCloudAttachments,
  cloudConnectionUnavailable,
  readCloudConnection,
  withCloudConnectionOwner,
  withConnectionLock,
} from './cloud-connection-record.ts';
import { requireCloudConnectionUse } from './cloud-access.ts';
import {
  type CloudSessionBinding,
  readRemoteConnectionState,
  type RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';

type ReleaseProxyFrontLease = (
  state: RemoteConnectionState,
  attachment: ProxyFrontAttachment,
) => Promise<void>;

export async function resolveCloudAdmission(options: {
  /** Ends the lease of an expired proxy front, through the hosted daemon that issued it. */
  releaseProxyFrontLease?: ReleaseProxyFrontLease;
  command: string;
  usesSessions: boolean;
  forget?: boolean;
  stateDir: string;
  host: HostEnvironment;
  session: string | undefined;
  binding: CloudSessionBinding | undefined;
  remoteConfig?: string;
  remoteRoute?: boolean;
}) {
  const { command, usesSessions, stateDir, session, binding } = options;
  if (!usesSessions || command === 'auth' || (command === 'disconnect' && options.forget)) return;
  const sweep = () =>
    sweepAdmittedExpiredBookings(stateDir, options.host, options.releaseProxyFrontLease);
  if (command === 'connect' || command === 'connection' || command === 'disconnect') {
    await sweep();
    return;
  }
  const location = { stateDir, session: session ?? 'default' };
  // A device command on a hosted booking is admitted before anything reads or tears it down.
  if (binding) await admitBookedCaller(location, binding, options.host);
  await sweep();
  return await admitSessionCommand(location, binding, options);
}

/** Admits a device command to its session's connection, and fences its dispatch by generation. */
async function admitSessionCommand(
  location: ConnectionLocation,
  binding: CloudSessionBinding | undefined,
  options: { remoteConfig?: string; remoteRoute?: boolean },
) {
  if (!binding && isLegacyCloudProfile(location.stateDir, options.remoteConfig)) {
    throw new AppError(
      'COMMAND_FAILED',
      'Reconnect this session with connect cloud --force before using it.',
    );
  }
  if (!binding) {
    if (readCloudConnection(location)) {
      throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.ownsSession.reason);
    }
    if (!options.remoteRoute && !options.remoteConfig) return;
  }
  if (binding) await withCloudConnectionOwner(location, binding.generation, () => {});
  return <T>(start: () => Promise<T>, _phase?: 'startup' | 'dispatch') =>
    withCloudConnectionOwner(location, binding?.generation, start);
}

/** Clears what expired bookings left, for the bookings this caller is admitted to. */
async function sweepAdmittedExpiredBookings(
  stateDir: string,
  host: HostEnvironment,
  release: ReleaseProxyFrontLease | undefined,
): Promise<void> {
  await cleanExpiredCloudAttachments(
    stateDir,
    (record) => admitsExpiredBooking(stateDir, host.env, record),
    async (location, generation) => {
      const { stopHostedPluginDaemon } = await import('./cloud-plugin-attachment.ts');
      await stopHostedPluginDaemon(location, generation, host);
    },
    async (location, attachment) => {
      const state = readRemoteConnectionState(location);
      if (!release || !state) return;
      try {
        await release(state, attachment);
      } catch (error) {
        // The attachment is removed either way; the front ends the lease when heartbeats stop.
        emitDiagnostic({
          level: 'warn',
          phase: 'proxy_front_lease_release_failed',
          data: { session: location.session, message: errorMessage(error) },
        });
      }
    },
  );
}

/**
 * Requires the identity that booked the selected generation, under its lock. A generation's
 * booking identity never changes, so the admission holds for the command that follows.
 */
async function admitBookedCaller(
  location: ConnectionLocation,
  binding: CloudSessionBinding,
  host: HostEnvironment,
): Promise<void> {
  await withConnectionLock(location.stateDir, location.session, async () => {
    const record = readCloudConnection(location);
    if (
      record?.generation !== binding.generation ||
      record.id !== binding.id ||
      record.brokerReleased
    ) {
      throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
    }
    requireCloudConnectionUse({
      stateDir: location.stateDir,
      env: host.env,
      booking: record,
    });
  });
}

/** The sweep clears an expired booking only for a caller admitted to it. */
function admitsExpiredBooking(
  stateDir: string,
  env: HostEnvironment['env'],
  record: CloudConnectionRecord,
): boolean {
  try {
    requireCloudConnectionUse({ stateDir, env, booking: record });
    return true;
  } catch {
    return false;
  }
}

export function isLegacyCloudProfile(stateDir: string, remoteConfig: string | undefined): boolean {
  return Boolean(
    remoteConfig &&
    path.dirname(remoteConfig) === path.join(stateDir, 'remote-connections', 'generated') &&
    /^cloud-[a-f0-9]+\.json$/.test(path.basename(remoteConfig)),
  );
}

export function requireLegacyTeardownCredential(
  state: RemoteConnectionState,
  flags: Pick<CliFlags, 'daemonAuthToken' | 'daemonBaseUrl'>,
): string {
  const { daemonAuthToken, daemonBaseUrl } = flags;
  const baseUrl = daemonBaseUrl && parseCloudEndpoint(daemonBaseUrl, 'https:', 'http:');
  const saved =
    state.daemon?.baseUrl && parseCloudEndpoint(state.daemon.baseUrl, 'https:', 'http:');
  if (daemonAuthToken?.trim() && baseUrl && baseUrl.href === (saved || undefined)?.href) {
    return daemonAuthToken;
  }
  throw new AppError(
    'UNAUTHORIZED',
    'Disconnecting a legacy cloud connection requires a credential for its saved daemon endpoint.',
    {
      hint: 'Set AGENT_DEVICE_DAEMON_BASE_URL for the saved daemon and provide its token with --daemon-auth-token or AGENT_DEVICE_DAEMON_AUTH_TOKEN.',
    },
  );
}

function hasNamedCloudConnection(location: ConnectionLocation): boolean {
  const state = readRemoteConnectionState(location);
  return Boolean(
    readCloudConnection(location) ||
    state?.cloudSession ||
    isLegacyCloudProfile(location.stateDir, state?.remoteConfigPath),
  );
}

export async function resolveConnectionAuthFlags(options: {
  command: string;
  positionals: string[];
  flags: CliFlags;
  host: HostEnvironment;
  location: ConnectionLocation;
}): Promise<CliFlags> {
  const { command, positionals, flags, host, location } = options;
  if (await usesCloudSessionAuth(command, positionals, flags, host, location)) return flags;
  const resolution = await resolveRemoteAuthForCli({
    command,
    flags,
    stateDir: location.stateDir,
    env: host.env,
  });
  return resolution.flags;
}

async function usesCloudSessionAuth(
  command: string,
  positionals: string[],
  flags: CliFlags,
  host: HostEnvironment,
  location: ConnectionLocation,
): Promise<boolean> {
  if (command === 'disconnect') return flags.forget || hasNamedCloudConnection(location);
  if (command !== 'connect') return false;
  const { selectCloudSessionPath } = await import('./connect-provider-adapters.ts');
  try {
    return selectCloudSessionPath(positionals[0], flags);
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'INVALID_ARGS') throw error;
    const { readConnectProvider } = await import('./provider-policy.ts');
    await readConnectProvider(positionals, host.env);
    throw error;
  }
}
