import {
  type DevicePin,
  isFlagSupportedForCommand,
  mergeDefinedFlags,
  resolveConfigDefaults,
} from '@agent-device/command-surface';
import { finalizeParsedArgs, parseRawArgs } from './parser/args.ts';
import { connectEnvironment, resolveRemoteConfigDefaults } from './remote-config-flags.ts';
import { type EnvMap } from '@agent-device/kernel/source-value';
import type { FlagKey } from '@agent-device/command-registry/flag-types';

export type ResolvedCliOptions = ReturnType<typeof finalizeParsedArgs> & {
  providedFlags: ReturnType<typeof parseRawArgs>['providedFlags'];
  remoteConfigLeaseProvider: ReturnType<typeof resolveRemoteConfigDefaults>['leaseProvider'];
  /** Enforced on every finished daemon request by the client (`assertRequestHonorsDevicePin`). */
  devicePin: DevicePin | undefined;
};

export function resolveCliOptions(
  argv: string[],
  options: {
    cwd: string;
    env: EnvMap;
    strictFlags?: boolean;
  },
): ResolvedCliOptions {
  const rawParsed = parseRawArgs(argv);
  const { cwd, env } = options;
  const remoteConfig = shouldApplyRemoteConfigDefaults(rawParsed.command)
    ? resolveRemoteConfigDefaults({
        remoteConfig: rawParsed.flags.remoteConfig,
        cwd,
        env: rawParsed.command === 'connect' ? connectEnvironment(env) : env,
      })
    : { flags: {} };
  const configDefaults = resolveConfigDefaults({
    command: rawParsed.command,
    cwd,
    cliFlags: rawParsed.flags,
    env,
  });
  const devicePin = configDefaults.devicePin;
  const defaultFlags = mergeDefinedFlags(configDefaults.flags, remoteConfig.flags);
  const finalized = finalizeParsedArgs(rawParsed, {
    strictFlags: options?.strictFlags,
    defaultFlags,
  });
  // The flags drop the profile's lease provider, which decides whether a session is required (#3931).
  return {
    ...finalized,
    providedFlags: rawParsed.providedFlags,
    remoteConfigLeaseProvider: remoteConfig.leaseProvider,
    devicePin,
  };
}

function shouldApplyRemoteConfigDefaults(command: string | null): boolean {
  return command !== null && isFlagSupportedForCommand('remoteConfig', command);
}

const METRO_RUNTIME_OVERRIDE_FLAG_KEYS = new Set<FlagKey>([
  'launchUrl',
  'kind',
  'metroBearerToken',
  'metroKind',
  'metroListenHost',
  'metroNoInstallDeps',
  'metroNoReuseExisting',
  'metroPreparePort',
  'metroProbeTimeoutMs',
  'metroProjectRoot',
  'metroProxyBaseUrl',
  'metroPublicBaseUrl',
  'metroRuntimeFile',
  'metroStartupTimeoutMs',
  'metroStatusHost',
]);

const REMOTE_MATERIALIZATION_DEFERRED_COMMANDS = new Set([
  'connect',
  'connection',
  'close',
  'disconnect',
  'metro',
  'session',
  'takeover',
]);

export function runsOnRemoteConnection(command: string): boolean {
  return isFlagSupportedForCommand('session', command);
}

export function shouldMaterializeRemoteConnection(command: string): boolean {
  return runsOnRemoteConnection(command) && !REMOTE_MATERIALIZATION_DEFERRED_COMMANDS.has(command);
}

export function shouldResolveRemoteAuth(command: string): boolean {
  // `connection status` reports the stored record and sends no daemon request.
  return runsOnRemoteConnection(command) && command !== 'connection';
}

export function hasExplicitMetroRuntimeOverrides(explicitFlagKeys: Set<FlagKey>): boolean {
  for (const key of METRO_RUNTIME_OVERRIDE_FLAG_KEYS) {
    if (explicitFlagKeys.has(key)) {
      return true;
    }
  }
  return false;
}
