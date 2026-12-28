import fs from 'node:fs';
import path from 'node:path';
import {
  REMOTE_CONFIG_PROFILE_FIELD_SPECS,
  getRemoteConfigEnvNames,
  getRemoteConfigFieldSpec,
  type RemoteConfigFieldSpec,
  type RemoteConfigProfile,
  type RemoteConfigProfileOptions,
  type ResolvedRemoteConfigProfile,
} from './remote-config-schema.ts';
import { AppError } from '@agent-device/kernel/errors';
import { canonicalLeaseProvider } from '@agent-device/kernel/contracts';
import { hasParentPathStep, resolveUserPath } from '@agent-device/host-kit/path-resolution';
import { parseSourceValue, type EnvMap } from '@agent-device/kernel/source-value';

// Deliberately narrower than `resolveRemoteConfigProfile`: this reads only
// what the config *file itself* declares, with no ambient environment
// defaults merged in. Callers that need to know a credential provably
// belongs to a specific profile (not "some token was available from
// somewhere") must use this, not the env-merged resolver, or provenance is
// lost — an env var is global and cannot say which endpoint it belongs to.
export function readRemoteConfigFile(
  options: RemoteConfigProfileOptions,
): ResolvedRemoteConfigProfile {
  const { env } = options;
  const resolvedPath = resolveRemoteConfigPath(options);
  if (!fs.existsSync(resolvedPath)) {
    throw new AppError('INVALID_ARGS', `Remote config file not found: ${resolvedPath}`);
  }

  let raw: string;
  try {
    raw = fs.readFileSync(resolvedPath, 'utf8');
  } catch (error) {
    throw new AppError('INVALID_ARGS', `Failed to read remote config file: ${resolvedPath}`, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new AppError('INVALID_ARGS', `Invalid JSON in remote config file: ${resolvedPath}`, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError(
      'INVALID_ARGS',
      `Remote config file must contain a JSON object: ${resolvedPath}`,
    );
  }

  const profile: RemoteConfigProfile = {};
  const source = parsed as Record<string, unknown>;
  const configDir = path.dirname(resolvedPath);
  for (const [rawKey, rawValue] of Object.entries(source)) {
    const spec = getRemoteConfigFieldSpec(rawKey as keyof RemoteConfigProfile);
    if (!spec) {
      throw new AppError(
        'INVALID_ARGS',
        `Unsupported remote config key "${rawKey}" in remote config file ${resolvedPath}.`,
      );
    }
    const parsedValue = parseProfileFieldValue(spec, rawValue, resolvedPath);
    (profile as Record<string, unknown>)[spec.key] =
      typeof parsedValue === 'string' && 'path' in spec && spec.path
        ? resolveUserPath(parsedValue, { cwd: configDir, env })
        : parsedValue;
  }

  return { resolvedPath, profile };
}

function parseProfileFieldValue(
  spec: RemoteConfigFieldSpec,
  rawValue: unknown,
  configPath: string,
): unknown {
  if (spec.key === 'leaseProvider' && typeof rawValue === 'string') {
    return canonicalLeaseProvider(rawValue);
  }
  return parseSourceValue(spec, rawValue, `remote config file ${configPath}`, spec.key);
}

function resolveEnvPathFieldValue(
  spec: RemoteConfigFieldSpec,
  parsedValue: unknown,
  cwd: string,
  env: EnvMap,
): unknown {
  if (typeof parsedValue !== 'string' || !('path' in spec) || !spec.path) {
    return parsedValue;
  }
  const trimmed = parsedValue.trim();
  if (spec.key === 'stateDir' && hasParentPathStep(trimmed)) {
    return trimmed;
  }
  return resolveUserPath(trimmed, { cwd, env });
}

function readRemoteConfigEnvDefaults(env: EnvMap, cwd: string): RemoteConfigProfile {
  const profile: RemoteConfigProfile = {};
  for (const spec of REMOTE_CONFIG_PROFILE_FIELD_SPECS) {
    const envMatch = getRemoteConfigEnvNames(spec.key)
      .map((name) => ({ name, value: env[name] }))
      .find((entry) => typeof entry.value === 'string' && entry.value.trim().length > 0);
    if (!envMatch) continue;
    const parsedValue = parseSourceValue(
      spec,
      envMatch.value,
      `environment variable ${envMatch.name}`,
      envMatch.name,
    );
    (profile as Record<string, unknown>)[spec.key] = resolveEnvPathFieldValue(
      spec,
      parsedValue,
      cwd,
      env,
    );
  }
  return profile;
}

function mergeRemoteConfigProfile(
  ...profiles: Array<RemoteConfigProfile | null | undefined>
): RemoteConfigProfile {
  const merged: RemoteConfigProfile = {};
  for (const profile of profiles) {
    if (!profile) continue;
    for (const spec of REMOTE_CONFIG_PROFILE_FIELD_SPECS) {
      const value = profile[spec.key];
      if (value !== undefined) {
        (merged as Record<string, unknown>)[spec.key] = value;
      }
    }
  }
  return merged;
}

export function resolveRemoteConfigPath(options: RemoteConfigProfileOptions): string {
  const { env } = options;
  return resolveUserPath(options.configPath, { cwd: options.cwd, env });
}

export function resolveRemoteConfigProfile(
  options: RemoteConfigProfileOptions,
): ResolvedRemoteConfigProfile {
  const loaded = readRemoteConfigFile(options);
  return {
    resolvedPath: loaded.resolvedPath,
    profile: mergeRemoteConfigProfile(
      readRemoteConfigEnvDefaults(options.env, options.cwd),
      loaded.profile,
    ),
  };
}
