import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

/** Every `details.reason` this module raises when it reads the Revyl credentials. */
const REVYL_CREDENTIAL_REASONS = {
  // No Revyl API key is set, so the provider cannot authenticate the request.
  missingCredentials: { reason: 'missing_provider_credentials' },
} as const satisfies ReasonTable<'revyl provider'>;

export const REVYL_API_KEY_VARIABLE = 'REVYL_API_KEY';
export const REVYL_API_URL_VARIABLE = 'REVYL_API_URL';
const REVYL_ARTIFACT_ORIGINS_VARIABLE = 'REVYL_ARTIFACT_ORIGINS';

export type RevylCredentials = Readonly<{
  apiKey: string;
  /** Overrides the Revyl backend origin; unset uses the public backend. */
  apiUrl: string | undefined;
  /** Exact storage origins that may receive session build bytes. */
  artifactOrigins?: readonly string[];
}>;

type ResolvedRevylCredentials = RevylCredentials & Readonly<{ artifactOrigins: readonly string[] }>;

/**
 * Reads the Revyl credentials from a host environment. `command` names the entry point in the
 * refusal, so the caller who missed the key is told what to set and where to get it.
 */
export function requireRevylCredentials(
  env: Readonly<Record<string, string | undefined>>,
  command: string,
  artifactOrigins?: readonly string[],
): ResolvedRevylCredentials {
  const apiKey = env[REVYL_API_KEY_VARIABLE]?.trim();
  if (apiKey) {
    return {
      apiKey,
      apiUrl: env[REVYL_API_URL_VARIABLE]?.trim() || undefined,
      artifactOrigins:
        artifactOrigins ?? splitArtifactOrigins(env[REVYL_ARTIFACT_ORIGINS_VARIABLE]),
    };
  }
  throw new AppError('INVALID_ARGS', `${command} requires a Revyl API key.`, {
    reason: REVYL_CREDENTIAL_REASONS.missingCredentials.reason,
    hint: `Set ${REVYL_API_KEY_VARIABLE} to a Revyl API key. Revyl issues keys to its customers; a partner integration gets one through Revyl's partner program.`,
    variables: [REVYL_API_KEY_VARIABLE],
  });
}

function splitArtifactOrigins(value: string | undefined): readonly string[] {
  if (!value?.trim()) return [];
  return value
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}
