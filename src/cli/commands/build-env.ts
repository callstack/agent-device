import type { CliFlags } from '@agent-device/contracts/command';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { MIN_REDACTED_LENGTH, redactableForms } from '@agent-device/kernel/redaction';
import { isCredentialVariable } from '../browser-launch.ts';

const BUILD_ENV = {
  // --env takes the name of an environment variable, never its value.
  name: { reason: 'build_env_invalid' },
  // A variable that --env names is unset or empty. Set it in the environment of the command.
  unset: { reason: 'build_env_unset' },
  // --env names an agent-device credential or the build account key, or a variable with the same value.
  credential: { reason: 'build_env_credential' },
} as const satisfies ReasonTable<'build'>;

export type BuildVariables = Readonly<Record<string, string>>;

function refusal(kind: keyof typeof BUILD_ENV, message: string, hint: string) {
  return new AppError('INVALID_ARGS', message, { ...BUILD_ENV[kind], hint });
}

export function credentialRefusal(option = 'An --env option') {
  return refusal(
    'credential',
    `${option} selects a credential of agent-device or of the build account.`,
    'Remove it. A build never needs this credential.',
  );
}

/**
 * Reads the variables that `--env` names. A refusal gives the position of the option and never its
 * text, because a shell can put a value there: `--env "$TOKEN"`.
 */
export function buildVariables(
  { buildEnv = [], buildKeyEnv }: CliFlags,
  env: NodeJS.ProcessEnv,
): BuildVariables {
  const isCredential = (name: string) => name === buildKeyEnv || isCredentialVariable(name);
  const credentials = new Set(
    Object.keys(env)
      .filter(isCredential)
      .map((name) => env[name]?.trim()),
  );
  const read = (name: string, index: number) => {
    const option = `--env option ${index + 1}`;
    if (!/^[a-z_][a-z0-9_]*$/i.test(name))
      throw refusal(
        'name',
        `${option} is not a variable name.`,
        'Set the value in your environment and pass only the name: --env NAME.',
      );
    if (isCredential(name)) throw credentialRefusal(option);
    const value = Object.hasOwn(env, name) ? env[name] : undefined;
    if (!value?.trim())
      throw refusal(
        'unset',
        `${option} names a variable that is not set or is empty.`,
        'Set it in the environment of this command. Pass --env NAME, not --env "$NAME".',
      );
    if (credentials.has(value.trim())) throw credentialRefusal(option);
    return [name, value] as const;
  };
  return Object.fromEntries(buildEnv.map(read));
}

/** Names what the build receives. A value too short to redact is usually a setting, so it only warns. */
export function describeVariables(variables: BuildVariables) {
  const names = Object.keys(variables);
  if (!names.length) return;
  const short = names.filter((name) => !redactableForms(variables[name]!).length);
  const warning = `Build errors can show ${short.join(', ')}: a value under ${MIN_REDACTED_LENGTH} characters is not hidden.`;
  return `Every script in the build can read ${names.join(', ')}.${short.length ? ` ${warning}` : ''}`;
}
