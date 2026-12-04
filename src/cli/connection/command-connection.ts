import fs from 'node:fs';
import {
  admitDaemonStateRoot,
  resolveDaemonPaths,
} from '@agent-device/daemon-contracts/daemon-resolution';
import type { CliFlags } from '@agent-device/contracts/command';
import type { FlagKey } from '@agent-device/command-registry/flag-types';
import { registerDiagnosticSensitiveValue } from '@agent-device/host-kit/diagnostics';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { resolveRemoteConfigProfile } from '@agent-device/remote/remote-config';
import type { RemoteConfigProfile } from '@agent-device/remote/remote-config-schema';
import {
  buildRemoteConnectionDefaults,
  claimRemoteConnectionDefaults,
  readRemoteConnectionDefault,
  readRemoteConnectionState,
  requireLeasedConnectionSession,
  resolveRemoteConnectionDefaults,
  type RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { profileToCliFlags } from '../remote-config-flags.ts';
import { isLegacyCloudProfile } from './active-connection.ts';
import { readCloudConnection } from './cloud-connection-record.ts';
import { selectCloudSessionPath } from './connect-provider-adapters.ts';

/** The session a hosted cloud connect books, and bare commands then use, when no session is named. */
const DEFAULT_CLOUD_SESSION = 'default';

/**
 * Names the reserved default session for a command that names none, so it takes the named path.
 *
 * `connect cloud` books under it. Any other command that takes a session resolves to it while it
 * holds a hosted booking. Otherwise the command keeps the unnamed lookup: the default session, then
 * the active-session pointer, with leased connections refused.
 */
export function resolveDefaultCloudSession(options: {
  flags: CliFlags;
  command: string;
  positionals: string[];
  host: HostEnvironment;
  takesSession: boolean;
}): CliFlags {
  const { flags, command, host } = options;
  if (flags.session !== undefined || flags.remoteConfig || !options.takesSession) return flags;
  const named = { ...flags, session: DEFAULT_CLOUD_SESSION };
  if (command === 'connect') {
    return selectCloudSessionPath(options.positionals[0], flags) ? named : flags;
  }
  const location = {
    stateDir: resolveDaemonPaths(flags.stateDir, host).baseDir,
    session: DEFAULT_CLOUD_SESSION,
  };
  const hosted = readCloudConnection(location) || readRemoteConnectionState(location)?.cloudSession;
  return hosted ? named : flags;
}

export type CommandConnection = {
  stateDir: string;
  storedState: RemoteConnectionState | null;
  remoteConfigPath: string;
  profile: RemoteConfigProfile;
};

type CommandConnectionOptions = {
  host: HostEnvironment;
  flags: CliFlags;
  explicitFlagKeys: Set<FlagKey>;
  readDefaults: boolean;
  materializes: boolean;
  command?: string;
};

type CommandConnectionContext = {
  daemonPaths: ReturnType<typeof resolveDaemonPaths>;
  effectiveFlags: CliFlags;
  defaults: ReturnType<typeof buildRemoteConnectionDefaults> | null;
  connection: CommandConnection | null;
};

export function resolveCommandConnection(
  options: CommandConnectionOptions,
): CommandConnectionContext {
  const { host, flags, explicitFlagKeys } = options;
  const paths = resolveDaemonPaths(flags.stateDir, host);
  const disconnects = options.command === 'disconnect';
  const establishes = disconnects || options.command === 'connect';
  admitDaemonStateRoot({ paths, mode: establishes ? 'establish' : 'repair' });
  const request = { ...host, session: flags.session, remoteConfig: flags.remoteConfig };
  if (disconnects && flags.forget) {
    return { daemonPaths: paths, effectiveFlags: flags, defaults: null, connection: null };
  }
  if (disconnects) {
    const defaults = claimRemoteConnectionDefaults({ ...request, stateDir: paths.baseDir });
    const merged = mergeConnectionFlags(flags, defaults.flags, explicitFlagKeys);
    const effectiveFlags = legacyDisconnectFlags(defaults.claimed, paths.baseDir, merged, options);
    // The saved profile can name another root, which the disconnect handler locks.
    const lockPaths = resolveDaemonPaths(effectiveFlags.stateDir, host);
    if (!fs.existsSync(lockPaths.baseDir)) {
      admitDaemonStateRoot({ paths: lockPaths, mode: 'establish' });
    }
    return {
      daemonPaths: paths,
      effectiveFlags,
      defaults,
      connection: null,
    };
  }
  const storedState = options.readDefaults
    ? readRemoteConnectionDefault({ stateDir: paths.baseDir, session: flags.session })
    : null;
  const defaults = resolveRemoteConnectionDefaults({
    ...request,
    state: storedState,
  });
  const merged = defaults ? mergeConnectionFlags(flags, defaults.flags, explicitFlagKeys) : flags;
  if (!options.materializes || !merged.remoteConfig) {
    return { daemonPaths: paths, effectiveFlags: merged, defaults, connection: null };
  }
  return resolveMaterializingConnection(options, {
    paths,
    storedState,
    defaults,
    merged,
    remoteConfig: merged.remoteConfig,
  });
}

function legacyDisconnectFlags(
  state: RemoteConnectionState | null | undefined,
  stateDir: string,
  flags: CliFlags,
  { host: { env }, flags: input, explicitFlagKeys }: CommandConnectionOptions,
): CliFlags {
  if (!state || state.cloudSession || !isLegacyCloudProfile(stateDir, state.remoteConfigPath))
    return flags;
  const token = explicitFlagKeys.has('daemonAuthToken')
    ? input.daemonAuthToken
    : env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
  return {
    ...flags,
    daemonBaseUrl: env.AGENT_DEVICE_DAEMON_BASE_URL,
    daemonAuthToken: token?.trim(),
  };
}

function resolveMaterializingConnection(
  options: CommandConnectionOptions,
  discovery: {
    paths: ReturnType<typeof resolveDaemonPaths>;
    storedState: RemoteConnectionState | null;
    defaults: ReturnType<typeof resolveRemoteConnectionDefaults>;
    merged: CliFlags;
    remoteConfig: string;
  },
): CommandConnectionContext {
  const { host, flags, explicitFlagKeys } = options;
  const { paths, storedState, defaults, merged, remoteConfig } = discovery;
  const { resolvedPath, profile } = defaults
    ? { resolvedPath: defaults.state.remoteConfigPath, profile: defaults.profile }
    : resolveRemoteConfigProfile({ ...host, configPath: remoteConfig });
  const daemonPaths =
    merged.stateDir === flags.stateDir ? paths : resolveDaemonPaths(merged.stateDir, host);
  const stateDir = daemonPaths.baseDir;
  const redirected = stateDir !== paths.baseDir;
  if (redirected && merged.daemonAuthToken) {
    registerDiagnosticSensitiveValue(merged.daemonAuthToken);
  }
  const selected = selectCommandRecord({
    daemonPaths,
    redirected,
    storedState,
    session: merged.session ?? 'default',
    requestedSession: flags.session,
  });
  // The discovery record can point at a profile that redirects the state directory. Once that
  // happens, only the record from the effective directory supplies connection defaults.
  const selectedDefaults = redirected
    ? selected && buildRemoteConnectionDefaults(selected, profile)
    : defaults;
  const profileFlags = profileToCliFlags(profile);
  const selectedFlags = redirected
    ? mergeConnectionFlags(flags, selectedDefaults?.flags ?? profileFlags, explicitFlagKeys)
    : merged;
  const effectiveFlags = {
    ...profileFlags,
    ...selectedFlags,
    stateDir,
    remoteConfig: resolvedPath,
    session: merged.session,
  };
  if (redirected && selected?.daemon && selected.daemon.baseUrl === undefined) {
    effectiveFlags.daemonBaseUrl = flags.daemonBaseUrl;
  }

  return {
    daemonPaths,
    effectiveFlags,
    defaults: selectedDefaults,
    connection: { stateDir, storedState: selected, remoteConfigPath: resolvedPath, profile },
  };
}

function selectCommandRecord(options: {
  daemonPaths: ReturnType<typeof resolveDaemonPaths>;
  redirected: boolean;
  storedState: RemoteConnectionState | null;
  session: string;
  requestedSession: string | undefined;
}): RemoteConnectionState | null {
  const { daemonPaths, redirected, storedState, session, requestedSession } = options;
  if (!redirected) return storedState?.session === session ? storedState : null;
  admitDaemonStateRoot({ paths: daemonPaths, mode: 'repair' });
  const selected = readRemoteConnectionState({ stateDir: daemonPaths.baseDir, session });
  if (selected) requireLeasedConnectionSession(selected, requestedSession);
  return selected;
}

function mergeConnectionFlags(
  flags: CliFlags,
  defaults: Partial<CliFlags>,
  explicitFlagKeys: Set<FlagKey>,
): CliFlags {
  const merged = { ...flags };
  for (const [key, value] of Object.entries(defaults) as Array<[FlagKey, unknown]>) {
    if (value === undefined) continue;
    if (explicitFlagKeys.has(key)) continue;
    (merged as Record<string, unknown>)[key] = value;
  }
  return merged;
}
