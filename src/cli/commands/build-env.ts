import type { CliFlags } from '@agent-device/contracts/command';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import {
  containsCredential,
  CREDENTIAL_VARIABLE_RE,
  linesToHide,
  MIN_HIDDEN_LENGTH,
} from '@agent-device/kernel/redaction';

const BUILD_ENV = {
  // --env takes the name of an environment variable, not its value. Name each variable once.
  name: { reason: 'build_env_invalid' },
  // A variable that --env names is unset or empty. Set it in the environment of the command.
  unset: { reason: 'build_env_unset' },
  // --env names a variable that contains a credential of agent-device or the build account key.
  credential: { reason: 'build_env_credential' },
} as const satisfies ReasonTable<'build'>;

const USAGE = 'Set the value in your environment and pass its name: --env NAME, not --env "$NAME".';

export type BuildVariables = Readonly<Record<string, string>>;

/** Gives the position and never the text, because a shell can put a value there: `--env "$TOKEN"`. */
function refuse(index: number, kind: keyof typeof BUILD_ENV, problem: string, hint = USAGE): never {
  const details = { ...BUILD_ENV[kind], hint };
  throw new AppError('INVALID_ARGS', `--env option ${index + 1} ${problem}`, details);
}

/** Refuses a variable that contains a credential, also inside other text such as `Bearer <key>`. */
export function refuseCredentials(variables: BuildVariables, held: (string | undefined)[]) {
  Object.values(variables).forEach((value, index) => {
    if (containsCredential(value, held))
      refuse(
        index,
        'credential',
        'contains a credential of agent-device or the build.',
        'Remove it.',
      );
  });
}

/** Reads the variables that `--env` names. `tokens` are credentials that the flags do not show. */
export function buildVariables(
  { buildEnv = [], buildKeyEnv = '', daemonAuthToken, metroBearerToken }: CliFlags,
  env: NodeJS.ProcessEnv,
  tokens: (string | undefined)[] = [],
): BuildVariables {
  const own = (name: string) => (Object.hasOwn(env, name) ? env[name] : undefined);
  const read = (name: string, index: number) => {
    if (!/^[a-z_][a-z0-9_]*$/i.test(name)) refuse(index, 'name', 'is not a variable name.');
    // A repeat would shift the position in every later refusal.
    if (buildEnv.indexOf(name) !== index) refuse(index, 'name', 'repeats a name.', 'Remove it.');
    const value = own(name);
    if (!value?.trim()) refuse(index, 'unset', 'names a variable that is not set or is empty.');
    return [name, value] as const;
  };
  const variables = Object.fromEntries(buildEnv.map(read));
  const names = Object.keys(env).filter((name) => CREDENTIAL_VARIABLE_RE.test(name));
  const held = [...names, buildKeyEnv].map(own);
  refuseCredentials(variables, [...held, ...tokens, daemonAuthToken, metroBearerToken]);
  return variables;
}

/** A value too short to hide is usually a setting, so it only warns. */
export function describeVariables(variables: BuildVariables) {
  const names = Object.keys(variables);
  const short = names.filter((name) => !linesToHide([variables[name]!]).length).join(', ');
  const warning = ` Errors can show ${short}: a value under ${MIN_HIDDEN_LENGTH} characters is not hidden.`;
  return names.length ? ` Variables for the build: ${names.join(', ')}.${short && warning}` : '';
}
