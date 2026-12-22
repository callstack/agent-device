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
  claimRemoteConnectionState,
  readRemoteConnectionDefault,
  readRemoteConnectionState,
  matchesRequestedRemoteConfig,
  requireLeasedConnectionSession,
  resolveRemoteConnectionDefaults,
  type RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { profileToCliFlags } from '../remote-config-flags.ts';
import { isLegacyCloudProfile } from './active-connection.ts';
import { readCloudConnection } from './cloud-connection-record.ts';
import { admitPairedHostedCaller } from './cloud-access.ts';
import { selectCloudSessionPath } from './connect-provider-adapters.ts';

/** The session a hosted cloud connect books, and bare commands then use, when no session is named. */
const DEFAULT_CLOUD_SESSION = 'default';

/** The admitted state root and the session a command acts on, which binding settings then read. */
export type CommandSession = {
  paths: ReturnType<typeof resolveDaemonPaths>;
  flags: CliFlags;
  /** The record `disconnect` claimed while selecting, which its lookup then tears down. */
  claimed?: RemoteConnectionState | null;
  /** A reservation can select disconnect before a candidate connection exists. */
  claimedCloudGeneration?: string;
  /** The `default` record that selected the session, which the lookup then reads from. */
  selected?: RemoteConnectionState;
};

/**
 * Admits the state root and names the session for a command that names none.
 *
 * `connect cloud` books `default`. Any other command that takes a session acts on `default` while it
 * holds a current hosted booking. Disconnect also targets a pending default booking or its rollback.
 * Otherwise the command keeps the unnamed lookup: the default session, then the active-session
 * pointer, with leased connections refused.
 */
export function selectCommandSession(options: {
  host: HostEnvironment;
  flags: CliFlags;
  command: string;
  positionals: string[];
  takesSession: boolean;
}): CommandSession {
  const { host, flags, command } = options;
  const paths = resolveDaemonPaths(flags.stateDir, host);
  const establishes = command === 'connect' || command === 'disconnect';
  admitDaemonStateRoot({ paths, mode: establishes ? 'establish' : 'repair' });
  if (!options.takesSession || flags.remoteConfig) return { paths, flags };
  if (command === 'disconnect' && !flags.forget) return selectDisconnectSession(paths, flags);
  if (flags.session !== undefined) return { paths, flags };
  const named = { ...flags, session: DEFAULT_CLOUD_SESSION };
  if (command === 'connect') {
    return { paths, flags: selectCloudSessionPath(options.positionals[0], flags) ? named : flags };
  }
  const stateDir = paths.baseDir;
  const record = readRemoteConnectionState({ stateDir, session: DEFAULT_CLOUD_SESSION });
  if (!record || !holdsCurrentBooking(stateDir, record)) return { paths, flags };
  return { paths, flags: named, selected: record };
}

function selectDisconnectSession(paths: CommandSession['paths'], flags: CliFlags): CommandSession {
  const stateDir = paths.baseDir;
  const session = flags.session ?? DEFAULT_CLOUD_SESSION;
  const booking = readCloudConnection({ stateDir, session });
  if (booking?.accountBinding && (booking.phase === 'pending' || booking.rollback)) {
    return { paths, flags: { ...flags, session }, claimedCloudGeneration: booking.generation };
  }
  if (flags.session !== undefined) return { paths, flags };
  // The unnamed claim tries the default session first, then the active-session pointer.
  const claimed = claimRemoteConnectionState({ stateDir, session: undefined });
  if (!claimed || !holdsCurrentBooking(stateDir, claimed)) return { paths, flags, claimed };
  return { paths, flags: { ...flags, session }, claimed, selected: claimed };
}

/**
 * A current hosted booking: a saved binding before its deadline, whose broker record committed that
 * generation and was not released. An unreadable broker record leaves the binding as the evidence,
 * and the named path then reports the record.
 */
function holdsCurrentBooking(stateDir: string, state: RemoteConnectionState): boolean {
  const binding = state.session === DEFAULT_CLOUD_SESSION ? state.cloudSession : undefined;
  if (!binding || !(Date.parse(binding.deadlineAt) > Date.now())) return false;
  let record: ReturnType<typeof readCloudConnection>;
  try {
    record = readCloudConnection({ stateDir, session: DEFAULT_CLOUD_SESSION });
  } catch {
    return true;
  }
  return (
    record?.phase === 'committed' &&
    record.generation === binding.generation &&
    record.brokerReleased !== true
  );
}

export type CommandConnection = {
  stateDir: string;
  storedState: RemoteConnectionState | null;
  remoteConfigPath: string;
  profile: RemoteConfigProfile;
};

type CommandConnectionOptions = {
  host: HostEnvironment;
  session: CommandSession;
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
  const { paths, claimed, selected } = options.session;
  const disconnects = options.command === 'disconnect';
  const request = { ...host, session: flags.session, remoteConfig: flags.remoteConfig };
  if (disconnects && flags.forget) {
    return { daemonPaths: paths, effectiveFlags: flags, defaults: null, connection: null };
  }
  if (disconnects) {
    const defaults = claimRemoteConnectionDefaults({
      ...request,
      stateDir: paths.baseDir,
      claimed,
    });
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
    ? (selected ?? readRemoteConnectionDefault({ stateDir: paths.baseDir, session: flags.session }))
    : null;
  // Only the booking the command uses is admitted: another profile's record is set aside, and an
  // unselected booking needs its session named first.
  if (storedState?.cloudSession && matchesRequestedRemoteConfig(storedState, request)) {
    requireLeasedConnectionSession(storedState, flags.session);
    admitPairedHostedCaller(
      { stateDir: paths.baseDir, session: storedState.session },
      storedState.cloudSession,
      host.env,
    );
  }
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
    env: host.env,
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
  env: HostEnvironment['env'];
}): RemoteConnectionState | null {
  const { daemonPaths, redirected, storedState, session, requestedSession } = options;
  if (!redirected) return storedState?.session === session ? storedState : null;
  admitDaemonStateRoot({ paths: daemonPaths, mode: 'repair' });
  const selected = readRemoteConnectionState({ stateDir: daemonPaths.baseDir, session });
  if (selected) requireLeasedConnectionSession(selected, requestedSession);
  // The redirected directory's booking is the one the command uses, so its identity is checked.
  if (selected?.cloudSession) {
    admitPairedHostedCaller(
      { stateDir: daemonPaths.baseDir, session },
      selected.cloudSession,
      options.env,
    );
  }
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
