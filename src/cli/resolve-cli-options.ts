import {
  type DevicePin,
  isFlagSupportedForCommand,
  mergeDefinedFlags,
  resolveConfigDefaults,
} from '@agent-device/command-surface';
import { finalizeParsedArgs, parseRawArgs } from './parser/args.ts';
import { connectEnvironment, resolveRemoteConfigDefaults } from './remote-config-flags.ts';
import { type EnvMap } from '@agent-device/kernel/source-value';

export type ResolvedCliOptions = ReturnType<typeof finalizeParsedArgs> & {
  providedFlags: ReturnType<typeof parseRawArgs>['providedFlags'];
  remoteConfigLeaseProvider: ReturnType<typeof resolveRemoteConfigDefaults>['leaseProvider'];
  artifactQuery?: { leaseId?: string; runId?: string; providerSessionId?: string };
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
  const defaultFlags = mergeDefinedFlags({ ...configDefaults.flags }, remoteConfig.flags);
  const finalized = finalizeParsedArgs(rawParsed, {
    strictFlags: options?.strictFlags,
    defaultFlags,
  });
  const leaseId = rawParsed.flags.leaseId ?? configDefaults.flags.leaseId;
  const runId = rawParsed.flags.runId ?? configDefaults.flags.runId;
  const providerSessionId = finalized.positionals[0] ?? finalized.flags.providerSessionId;
  // The flags drop the profile's lease provider, which decides whether a session is required (#3931).
  return {
    ...finalized,
    providedFlags: rawParsed.providedFlags,
    remoteConfigLeaseProvider: remoteConfig.leaseProvider,
    artifactQuery:
      finalized.command === 'artifacts' && (leaseId || providerSessionId)
        ? { leaseId, runId, providerSessionId }
        : undefined,
    devicePin,
  };
}

function shouldApplyRemoteConfigDefaults(command: string | null): boolean {
  return command !== null && isFlagSupportedForCommand('remoteConfig', command);
}
