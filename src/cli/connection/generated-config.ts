import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRemoteConfigProfile } from '@agent-device/remote/remote-config';
import { canonicalLeaseProvider } from '@agent-device/kernel/contracts';
import {
  isRemoteConfigReferenced,
  readRemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import type {
  RemoteConfigProfile,
  ResolvedRemoteConfigProfile,
} from '@agent-device/remote/remote-config-schema';
import { publishFileSync } from '@agent-device/host-kit/file';
import { AppError, asAppError } from '@agent-device/kernel/errors';
import { type EnvMap } from '@agent-device/kernel/source-value';
import type { CliFlags } from '@agent-device/contracts/command';
import { profileToCliFlags } from '../remote-config-flags.ts';

const GENERATED_REMOTE_CONFIG_SECRET_KEYS = new Set(['daemonAuthToken', 'metroBearerToken']);

export function writeGeneratedRemoteConfig(options: {
  stateDir: string;
  provider: string;
  profile: RemoteConfigProfile;
  session?: string;
}): string {
  const normalized = normalizedGeneratedProfile(stripGeneratedProfileSecrets(options.profile));
  const configDir = path.join(options.stateDir, 'remote-connections', 'generated');
  const saved = findMatchingGeneratedProfile(options, configDir, normalized);
  if (saved) return saved;
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const configPath = path.join(
    configDir,
    `${safeProviderName(options.provider)}-${profileHash(normalized)}.json`,
  );
  publishFileSync({
    destination: configPath,
    contents: `${JSON.stringify(normalized, null, 2)}\n`,
    mode: 0o600,
    exactMode: true,
  });
  return configPath;
}

/** Removes a profile `connect` generated once no session record connects through it. */
export function removeGeneratedRemoteConfigIfUnused(options: {
  stateDir: string;
  remoteConfigPath: string;
}): void {
  const configDir = path.join(options.stateDir, 'remote-connections', 'generated');
  if (path.dirname(path.resolve(options.remoteConfigPath)) !== path.resolve(configDir)) return;
  if (isRemoteConfigReferenced(options)) return;
  fs.rmSync(options.remoteConfigPath, { force: true });
}

function resolveGeneratedRemoteConfigProfile(options: {
  configPath: string;
  cwd: string;
  env: EnvMap;
  provider: string;
}): ResolvedRemoteConfigProfile {
  try {
    // Re-read the generated file to reuse the standard env merge, type coercion, and path resolution.
    return resolveRemoteConfigProfile(options);
  } catch (error) {
    const appError = asAppError(error);
    throw new AppError(
      'COMMAND_FAILED',
      `${options.provider} connection profile returned invalid remote config.`,
      {
        generatedConfigPath: options.configPath,
        cause: appError.message,
      },
      appError,
    );
  }
}

export function requireConnectionTarget(flags: CliFlags, selected: RemoteConfigProfile['target']) {
  const supplied = selected ?? 'mobile';
  if (flags.target && flags.target !== supplied)
    throw new AppError(
      'INVALID_ARGS',
      'The connection provider does not supply the requested target.',
      { target: flags.target, supplied },
    );
}

export function persistAndResolveGeneratedProfile(options: {
  stateDir: string;
  cwd: string;
  env: EnvMap;
  provider: string;
  profile: RemoteConfigProfile;
  flags: CliFlags;
  extraFlags?: Partial<CliFlags>;
}): { flags: CliFlags; remoteConfigPath: string } {
  requireConnectionTarget(options.flags, options.profile.target);
  const remoteConfigPath = writeGeneratedRemoteConfig({
    stateDir: options.stateDir,
    provider: options.provider,
    profile: options.profile,
    session: options.flags.session ?? 'default',
  });
  const remoteConfig = resolveGeneratedRemoteConfigProfile({
    configPath: remoteConfigPath,
    cwd: options.cwd,
    env: options.env,
    provider: titleCaseProvider(options.provider),
  });
  return {
    flags: {
      ...profileToCliFlags(remoteConfig.profile),
      ...options.flags,
      ...(options.extraFlags ?? {}),
      remoteConfig: remoteConfig.resolvedPath,
    },
    remoteConfigPath: remoteConfig.resolvedPath,
  };
}

function findMatchingGeneratedProfile(
  options: { stateDir: string; provider: string; session?: string },
  configDir: string,
  normalized: unknown,
): string | undefined {
  if (options.session === undefined) return undefined;
  const state = readRemoteConnectionState({ stateDir: options.stateDir, session: options.session });
  if (!state) return undefined;
  const candidate = path.resolve(state.remoteConfigPath);
  if (path.dirname(candidate) !== path.resolve(configDir)) return undefined;
  const prefix = `${safeProviderName(options.provider)}-`;
  const name = path.basename(candidate);
  if (!name.startsWith(prefix) || !/^[a-f0-9]{16}\.json$/.test(name.slice(prefix.length))) {
    return undefined;
  }
  try {
    const raw = fs.readFileSync(candidate, 'utf8');
    if (crypto.createHash('sha256').update(raw).digest('hex') !== state.remoteConfigHash) {
      return undefined;
    }
    const previous = normalizedGeneratedProfile(JSON.parse(raw) as RemoteConfigProfile);
    return JSON.stringify(previous) === JSON.stringify(normalized)
      ? state.remoteConfigPath
      : undefined;
  } catch {
    return undefined;
  }
}

function normalizedGeneratedProfile(profile: RemoteConfigProfile): unknown {
  return normalizeJson({
    ...profile,
    leaseProvider: canonicalLeaseProvider(profile.leaseProvider),
  });
}

function stripGeneratedProfileSecrets(profile: RemoteConfigProfile): RemoteConfigProfile {
  return Object.fromEntries(
    Object.entries(profile).filter(([key]) => !GENERATED_REMOTE_CONFIG_SECRET_KEYS.has(key)),
  ) as RemoteConfigProfile;
}

function profileHash(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

function normalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeJson);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entryValue]) => entryValue !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entryValue]) => [key, normalizeJson(entryValue)]),
    );
  }
  return value;
}

function safeProviderName(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9._-]/g, '_') || 'generated';
}

function titleCaseProvider(value: string): string {
  const [first = '', ...rest] = value;
  return `${first.toUpperCase()}${rest.join('')}`;
}
