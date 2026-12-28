import type { CliFlags } from '@agent-device/contracts/command';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { describeAcceptedValues } from '@agent-device/kernel/source-value';
import {
  assertCommandPositionalArity,
  getCommandSchema,
  isFlagSupportedForCommand,
  mergeDefinedFlags,
} from '@agent-device/command-surface';
import {
  getFlagDefinition,
  getFlagDefinitions,
} from '@agent-device/command-registry/flag-registry';
import { HELP_REQUEST_FLAG_KEYS } from '@agent-device/command-registry/flag-groups';
import type { FlagDefinition, FlagKey } from '@agent-device/command-registry/flag-types';
import { applyCommandDefaults } from '@agent-device/command-registry/registry';
import { isKnownCliCommandName } from '@agent-device/command-registry/catalog';
import {
  cliCommandAlias,
  normalizeCliCommandAlias,
  retiredCliCommandMessage,
} from '@agent-device/command-registry/cli-command-aliases';
import {
  formatUnknownCommandMessage,
  formatUnknownFlagMessage,
  hasSingleCommandSuggestion,
  JOINED_FLAG_TOKEN_MESSAGE,
  UNKNOWN_COMMAND_POINTER,
} from './command-suggestions.ts';

type ParsedArgs = {
  command: string | null;
  positionals: string[];
  flags: CliFlags;
  warnings: string[];
};

type ParseArgsOptions = {
  strictFlags?: boolean;
};

type ScanMode = 'strict' | 'diagnostics';

type ParsedFlagRecord = {
  key: FlagKey;
  token: string;
};

type RawParsedArgs = ParsedArgs & {
  providedFlags: ParsedFlagRecord[];
};

type FinalizeArgsOptions = ParseArgsOptions & {
  defaultFlags?: Partial<CliFlags>;
};

/**
 * @internal High-level argv parser used by unit tests and build scripts.
 */
export function parseArgs(argv: string[], options?: FinalizeArgsOptions): ParsedArgs {
  return finalizeParsedArgs(parseRawArgs(argv), options);
}

export function parseRawArgs(inputArgv: string[]): RawParsedArgs {
  return scanArgs(inputArgv, 'strict');
}

/** Only diagnostics may read output flags past an invalid argument. */
export function readDiagnosticFlags(
  argv: string[],
): Pick<RawParsedArgs, 'command' | 'providedFlags'> {
  const { command, providedFlags } = scanArgs(argv, 'diagnostics');
  return { command, providedFlags };
}

function scanArgs(inputArgv: string[], mode: ScanMode): RawParsedArgs {
  const argv = [...inputArgv];
  const normalize = mode === 'strict' ? normalizeCommandAlias : normalizeCliCommandAlias;
  const parsed: RawParsedArgs = {
    command: null,
    flags: { json: false, help: false, version: false },
    positionals: [],
    providedFlags: [],
    warnings: [],
  };
  let rawCommand: string | null = null;
  let parseFlags = true;

  for (let i = 0; i < argv.length;) {
    const arg = argv[i]!;
    if (parseFlags && arg === '--') {
      parseFlags = false;
    } else if (parseFlags && isFlagArgument(arg, parsed)) {
      i = consumeFlag(argv, i, parsed, mode);
      continue;
    } else if (!parsed.command) {
      rawCommand = arg;
      parsed.command = normalize(arg);
    } else {
      parsed.positionals.push(arg);
    }
    i += 1;
  }

  applyAliasImpliedFlags(rawCommand, parsed.flags);
  return parsed;
}

function isFlagArgument(arg: string, { command, positionals }: RawParsedArgs): boolean {
  return (
    arg.startsWith('-') &&
    arg.length > 1 &&
    !shouldPreservePostCommandArgs(command) &&
    !isNegativeNumericPositional(command, positionals, arg)
  );
}

/** Returns the next index to read. A joined flag expands in place at the current index. */
function consumeFlag(argv: string[], index: number, parsed: RawParsedArgs, mode: ScanMode): number {
  const arg = argv[index]!;
  const [token, inlineValue] = arg.startsWith('--') ? splitLongFlag(arg) : [arg, undefined];
  if (isLegacyIgnoredSnapshotShortFlag(parsed.command, token)) return index + 1;

  // The command decides between options that share a name, also when it comes after them.
  const rest = mode === 'strict' ? argv.slice(index + (inlineValue === undefined ? 2 : 1)) : [];
  const command = parsed.command ?? scanArgs(rest, 'diagnostics').command;
  const definition = resolveFlagDefinition(token, command);
  if (shouldPassThroughLocalToolFlag(parsed.command, definition)) {
    parsed.positionals.push(arg);
    return index + 1;
  }
  try {
    if (!definition) {
      argv.splice(index, 1, ...splitJoinedFlagTokenOrThrow(arg, token, parsed.command));
      return index;
    }
    const { value, consumeNext } = parseFlagValue(
      definition,
      token,
      inlineValue,
      argv[index + 1],
      mode,
    );
    parsed.providedFlags.push({ key: definition.key, token });
    if (mode === 'strict') assignFlag(parsed.flags, definition, value);
    return index + (consumeNext ? 2 : 1);
  } catch (error) {
    if (mode === 'diagnostics' && error instanceof AppError) return index + 1;
    throw error;
  }
}

function assignFlag(
  flags: Record<string, unknown>,
  definition: FlagDefinition,
  value: unknown,
): void {
  const { key, multiple } = definition;
  const previous = flags[key];
  if (!multiple) flags[key] = value;
  else if (Array.isArray(previous)) flags[key] = [...previous, value];
  else flags[key] = previous === undefined ? [value] : [previous, value];
}

function applyAliasImpliedFlags(rawCommand: string | null, flags: CliFlags): void {
  if (!rawCommand) return;
  for (const key of cliCommandAlias(rawCommand)?.impliedFlags ?? []) {
    flags[key] = true;
  }
}

function isLegacyIgnoredSnapshotShortFlag(command: string | null, token: string): boolean {
  return token === '-c' && (command === 'snapshot' || command === 'diff');
}

function shouldPassThroughLocalToolFlag(
  command: string | null,
  definition: FlagDefinition | undefined,
): boolean {
  if (command !== 'react-devtools') return false;
  if (!definition) return true;
  return !isFlagSupportedForCommand(definition.key, command);
}

function isFlagAcceptedForRequest(
  key: FlagKey,
  command: string | null,
  helpFlag: boolean,
): boolean {
  if (HELP_REQUEST_FLAG_KEYS.has(key) && (helpFlag || command === 'help')) return true;
  return isFlagSupportedForCommand(key, command);
}

function shouldPreservePostCommandArgs(command: string | null): boolean {
  return command === 'cdp';
}

function resolveFlagDefinition(token: string, command: string | null): FlagDefinition | undefined {
  const definitions = getFlagDefinitions().filter((definition) => definition.names.includes(token));
  if (definitions.length <= 1) return definitions[0] ?? getFlagDefinition(token);
  if (command) {
    const commandDefinition = definitions.find((definition) =>
      isFlagSupportedForCommand(definition.key, command),
    );
    if (commandDefinition) return commandDefinition;
  }
  return getFlagDefinition(token);
}

export function finalizeParsedArgs(
  parsed: RawParsedArgs,
  options?: FinalizeArgsOptions,
): ParsedArgs {
  const strictFlags = options?.strictFlags ?? true;
  const warnings = [...parsed.warnings];
  const flags = mergeDefinedFlags(
    { json: false, help: false, version: false } as CliFlags,
    options?.defaultFlags ?? {},
  );
  mergeDefinedFlags(flags, parsed.flags);

  // Check if the command is known before validating flags
  // This ensures "Unknown command" errors take precedence over flag validation errors
  // However, skip this check if --help is provided, since cli.ts will handle it gracefully
  if (parsed.command && !isKnownCliCommandName(parsed.command) && !flags.help) {
    throw new AppError('INVALID_ARGS', formatUnknownCommandMessage(parsed.command));
  }

  const disallowed = parsed.providedFlags.filter(
    (entry) => !isFlagAcceptedForRequest(entry.key, parsed.command, flags.help),
  );
  // Lenient parsing warns about a refused flag and drops it.
  const refuse = (message: string, refused: readonly { key: FlagKey }[]) => {
    if (strictFlags) throw new AppError('INVALID_ARGS', message);
    warnings.push(message);
    for (const { key } of refused) delete (flags as Record<string, unknown>)[key];
  };
  if (disallowed.length > 0) {
    refuse(formatUnsupportedFlagMessage(parsed.command, disallowed), disallowed);
  }

  const unread = findFlagsTheActionCannotRead(parsed);
  if (unread !== undefined) {
    refuse(
      formatUnreadActionFlagMessage(parsed.command, unread.action, unread.flags),
      unread.flags,
    );
  }
  for (const key of Object.keys(flags) as FlagKey[]) {
    if (flags[key] === undefined) continue;
    if (!isFlagSupportedForCommand(key, parsed.command)) {
      delete (flags as Record<string, unknown>)[key];
    }
  }
  stripFlagsTheCommandTreatsAsExplicitOnly(parsed, flags);
  stripConfigSourcedGesturePanHold(parsed, flags);
  assertNoConflictingBackModeFlags(parsed);
  assertDisconnectAllNamesNoConnection(parsed);
  applyCommandDefaults(parsed.command, flags);
  const normalized = normalizeParsedCommandAliases({
    command: parsed.command,
    positionals: parsed.positionals,
    flags,
    warnings,
  });
  assertCommandPositionalArity(normalized.command, normalized.positionals);
  if (normalized.command === 'batch') {
    const stepSourceCount = (flags.steps ? 1 : 0) + (flags.stepsFile ? 1 : 0);
    if (stepSourceCount !== 1) {
      throw new AppError(
        'INVALID_ARGS',
        'batch requires exactly one step source: --steps or --steps-file.',
      );
    }
  }
  return normalized;
}

function assertNoConflictingBackModeFlags(parsed: RawParsedArgs): void {
  if (parsed.command !== 'back') return;
  const providedBackModeFlags = parsed.providedFlags.filter((entry) => entry.key === 'backMode');
  const distinctTokens = new Set(providedBackModeFlags.map((entry) => entry.token));
  if (distinctTokens.size <= 1) return;
  throw new AppError(
    'INVALID_ARGS',
    'back accepts only one explicit mode flag: use either --in-app or --system.',
  );
}

function assertDisconnectAllNamesNoConnection(parsed: RawParsedArgs): void {
  const naming: readonly FlagKey[] = ['session', 'remoteConfig', 'daemonAuthToken', 'forget'];
  const refused = parsed.providedFlags.find(({ key }) => naming.includes(key));
  if (!parsed.flags.disconnectAll || !refused) return;
  throw new AppError(
    'INVALID_ARGS',
    `disconnect --all releases every saved connection, so it does not accept ${refused.token}.`,
  );
}

// A shell that does not word-split unquoted variables (zsh) passes
// `F="--platform ios --udid X"; agent-device snapshot $F` as one argv token.
// Returns its pieces when every piece parses as a flag this command accepts;
// otherwise throws the unknown-flag error, or the value error of a known piece.
function splitJoinedFlagTokenOrThrow(arg: string, token: string, command: string | null): string[] {
  const unknownFlag = new AppError(
    'INVALID_ARGS',
    /\s/.test(arg) ? JOINED_FLAG_TOKEN_MESSAGE : formatUnknownFlagMessage(token, command),
  );
  if (!/\s/.test(arg)) throw unknownFlag;
  const pieces = arg.trim().split(/\s+/);
  for (let j = 0; j < pieces.length; j += 1) {
    const piece = pieces[j]!;
    const [pieceToken, inlineValue] = piece.startsWith('--')
      ? splitLongFlag(piece)
      : [piece, undefined];
    const definition = piece.startsWith('-')
      ? resolveFlagDefinition(pieceToken, command)
      : undefined;
    if (!definition || (command !== null && !isFlagSupportedForCommand(definition.key, command))) {
      throw unknownFlag;
    }
    if (parseFlagValue(definition, pieceToken, inlineValue, pieces[j + 1]).consumeNext) j += 1;
  }
  return pieces;
}

function splitLongFlag(flag: string): [string, string | undefined] {
  const equals = flag.indexOf('=');
  if (equals === -1) return [flag, undefined];
  return [flag.slice(0, equals), flag.slice(equals + 1)];
}

function parseFlagValue(
  definition: FlagDefinition,
  token: string,
  inlineValue: string | undefined,
  nextArg: string | undefined,
  mode: ScanMode = 'strict',
): { value: unknown; consumeNext: boolean } {
  if (definition.setValue !== undefined) {
    if (inlineValue !== undefined) {
      throw new AppError('INVALID_ARGS', `Flag ${token} does not take a value.`);
    }
    return { value: definition.setValue, consumeNext: false };
  }
  if (definition.type === 'boolean') {
    if (inlineValue !== undefined) {
      throw new AppError('INVALID_ARGS', `Flag ${token} does not take a value.`);
    }
    return { value: true, consumeNext: false };
  }
  if (definition.type === 'booleanOrString') {
    return parseOptionalPathFlag(token, inlineValue, nextArg);
  }

  const value = inlineValue ?? nextArg;
  if (value === undefined) {
    throw new AppError('INVALID_ARGS', `Flag ${token} requires a value.`);
  }
  if (inlineValue === undefined && looksLikeFlagToken(value)) {
    throw new AppError('INVALID_ARGS', `Flag ${token} requires a value.`);
  }

  // Even an invalid value occupies its argument slot, e.g. "cdp" in --platform cdp.
  if (mode === 'diagnostics') {
    return { value: undefined, consumeNext: inlineValue === undefined };
  }
  if (definition.type === 'stringList') {
    return { value: value === '' ? [] : value.split(','), consumeNext: inlineValue === undefined };
  }
  if (definition.type === 'string') {
    return { value, consumeNext: inlineValue === undefined };
  }
  if (definition.type === 'enum') {
    if (!definition.enumValues?.includes(value)) {
      throw invalidFlagValue(definition, token, value);
    }
    return { value, consumeNext: inlineValue === undefined };
  }
  return {
    value: parseNumericFlagValue(definition, token, value),
    consumeNext: inlineValue === undefined,
  };
}

function parseOptionalPathFlag(
  token: string,
  inlineValue: string | undefined,
  nextArg: string | undefined,
): { value: string | true; consumeNext: boolean } {
  if (inlineValue !== undefined) {
    if (inlineValue.trim().length === 0) {
      throw new AppError('INVALID_ARGS', `Flag ${token} requires a non-empty value when provided.`);
    }
    return { value: inlineValue, consumeNext: false };
  }
  if (nextArg === undefined || looksLikeFlagToken(nextArg)) {
    return { value: true, consumeNext: false };
  }
  if (shouldConsumeOptionalPathValue(nextArg)) {
    return { value: nextArg, consumeNext: true };
  }
  return { value: true, consumeNext: false };
}

function parseNumericFlagValue(definition: FlagDefinition, token: string, value: string): number {
  if (value.trim().length === 0) {
    throw new AppError('INVALID_ARGS', `Flag ${token} requires a value.`);
  }
  const parsed = Number(value);

  if (
    !Number.isFinite(parsed) ||
    (typeof definition.min === 'number' && parsed < definition.min) ||
    (typeof definition.max === 'number' && parsed > definition.max)
  ) {
    throw invalidFlagValue(definition, token, value);
  }
  return definition.type === 'int' ? Math.floor(parsed) : parsed;
}

function labelForFlag(token: string): string {
  return token.replace(/^-+/, '');
}

/** Why the parser refused a flag value before any command ran. */
const FLAG_VALUE_REFUSAL_REASONS = {
  // The value is not a number, falls outside the flag's range, or is not one of its enum values.
  invalid: { reason: 'flag_value_invalid' },
} as const satisfies ReasonTable<'command flags'>;

function invalidFlagValue(definition: FlagDefinition, token: string, value: string): AppError {
  // An int flag takes any number in range and floors it, so `--timeout 1.5` is accepted.
  const accepted =
    definition.type === 'int'
      ? `${describeAcceptedValues({ ...definition, type: 'number' })} (rounded down to an integer)`
      : describeAcceptedValues(definition);
  // Echo a value only when it is a number. An enum value or arbitrary text in a
  // numeric slot may be a credential the caller typed into the wrong place, and
  // the flag name plus the accepted set is enough to correct it.
  const echoValue =
    definition.type !== 'enum' && value.trim() !== '' && Number.isFinite(Number(value));
  return new AppError(
    'INVALID_ARGS',
    `Invalid ${labelForFlag(token)}${echoValue ? `: ${value}` : ''}. Expected ${accepted}.`,
    {
      reason: FLAG_VALUE_REFUSAL_REASONS.invalid.reason,
      flag: token,
      ...(definition.type === 'enum'
        ? { allowed: definition.enumValues }
        : { min: definition.min, max: definition.max }),
    },
  );
}

function looksLikeFlagToken(value: string): boolean {
  if (!value.startsWith('-') || value === '-') return false;
  const [token] = value.startsWith('--') ? splitLongFlag(value) : [value, undefined];
  return getFlagDefinition(token) !== undefined;
}

function shouldConsumeOptionalPathValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return false;
  if (
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('/')
  ) {
    return true;
  }
  if (trimmed.includes('/') || trimmed.includes('\\')) return true;
  return false;
}

function isNegativeNumericPositional(
  command: string | null,
  positionals: string[],
  arg: string,
): boolean {
  if (!isNegativeNumericToken(arg)) return false;
  if (!command) return false;
  const schema = getCommandSchema(command);
  if (!schema) return true;
  if (schema.allowsExtraPositionals) return true;
  const positionalArgs = schema.positionalArgs ?? [];
  if (positionalArgs.length === 0) return false;
  if (positionals.length < positionalArgs.length) return true;
  return positionalArgs.some((entry) => entry.includes('?'));
}

function isNegativeNumericToken(value: string): boolean {
  return /^-\d+(\.\d+)?$/.test(value);
}

function normalizeParsedCommandAliases(parsed: ParsedArgs): ParsedArgs {
  if (parsed.flags.help) {
    return parsed;
  }
  if (parsed.command === 'snapshot' && parsed.flags.snapshotDiff) {
    const { snapshotDiff: _snapshotDiff, ...remainingFlags } = parsed.flags;
    return {
      command: 'diff',
      positionals: ['snapshot', ...parsed.positionals],
      flags: remainingFlags,
      warnings: parsed.warnings,
    };
  }
  return parsed;
}

/**
 * Drops a declared explicit-only option whose value arrived only from config, env, or remote-config
 * defaults. `providedFlags` records what the command line typed, so a key absent from it is a default
 * the command must not consume: `settings permission grant camera` mutates the session app even when
 * AGENT_DEVICE_TARGET_APP names a different one. A typed value stays untouched.
 */
function stripFlagsTheCommandTreatsAsExplicitOnly(parsed: RawParsedArgs, flags: CliFlags): void {
  const explicitOnly = getCommandSchema(parsed.command)?.explicitOnlyFlags;
  if (explicitOnly === undefined) return;
  const typedKeys = new Set(parsed.providedFlags.map((entry) => entry.key));
  for (const key of explicitOnly) {
    if (typedKeys.has(key)) continue;
    delete (flags as Record<string, unknown>)[key];
  }
}

/**
 * Drops a config/env/remote-config `holdMs` for `gesture pan` unless the command line typed it.
 * A config default must never change a gesture kind it was not requested for: a press-oriented
 * `"holdMs": 300` would otherwise make every one-finger pan hold first and fail every two-finger
 * pan with INVALID_ARGS for a flag nobody passed. `gesture tap` keeps the config default, and a
 * typed `--hold-ms` always wins.
 */
function stripConfigSourcedGesturePanHold(parsed: RawParsedArgs, flags: CliFlags): void {
  if (parsed.command !== 'gesture' || parsed.positionals[0] !== 'pan') return;
  if (parsed.providedFlags.some((entry) => entry.key === 'holdMs')) return;
  delete (flags as Record<string, unknown>).holdMs;
}

/**
 * The typed options the selected action of a command cannot read.
 *
 * Only the options the table splits across actions are its business: a global flag such as `--json`
 * or `--no-record` is read by every action, and refusing one would refuse the command itself. A
 * command without the table, or positionals that select none of its actions, is left to the rest of
 * the parser.
 *
 * Config, env, and remote-config defaults never appear in `providedFlags`, which is why
 * `AGENT_DEVICE_FPS=30` does not fail `record stop`: a default the action ignores was never requested.
 */
function findFlagsTheActionCannotRead(
  parsed: RawParsedArgs,
): { action: string; flags: ParsedFlagRecord[] } | undefined {
  const flagsByAction = getCommandSchema(parsed.command)?.flagsByAction;
  if (flagsByAction === undefined) return undefined;
  const action = selectAction(Object.keys(flagsByAction), parsed.positionals);
  const reads = action === undefined ? undefined : flagsByAction[action];
  if (action === undefined || reads === undefined) return undefined;
  const actionScoped = new Set(Object.values(flagsByAction).flat());
  const flags = parsed.providedFlags.filter(
    (entry) => actionScoped.has(entry.key) && !reads.includes(entry.key),
  );
  return flags.length > 0 ? { action, flags } : undefined;
}

/**
 * The longest action whose words lead the positionals, so `perf cpu profile stop out.trace` selects
 * `cpu profile stop` and `perf frames sample` selects `frames`.
 */
function selectAction(
  actions: readonly string[],
  positionals: readonly string[],
): string | undefined {
  let selected: { action: string; words: number } | undefined;
  for (const action of actions) {
    const words = action.split(' ');
    if (selected !== undefined && words.length <= selected.words) continue;
    if (words.every((word, index) => positionals[index] === word)) {
      selected = { action, words: words.length };
    }
  }
  return selected?.action;
}

function formatUnreadActionFlagMessage(
  command: string | null,
  action: string,
  unread: ParsedFlagRecord[],
): string {
  const tokens = unread.map((entry) => entry.token).join(', ');
  return `${command} ${action} does not read ${tokens}. Run \`${command} ${action} --help\` for the options it reads.`;
}

function formatUnsupportedFlagMessage(
  command: string | null,
  disallowed: ParsedFlagRecord[],
): string {
  const unsupported = disallowed.map(({ token }) => token);
  if (!command) {
    return unsupported.length === 1
      ? `Flag ${unsupported[0]} requires a command that supports it.`
      : `Flags ${unsupported.join(', ')} require a command that supports them.`;
  }
  const message =
    unsupported.length === 1
      ? `Flag ${unsupported[0]} is not supported for command ${command}.`
      : `Flags ${unsupported.join(', ')} are not supported for command ${command}.`;
  const hints = getCommandSchema(command)?.text.refusedFlagHints;
  if (!hints) return message;
  const details = new Set(disallowed.map(({ key }) => hints[key]).filter(Boolean));
  return details.size > 0 ? [message, ...details].join(' ') : message;
}

// Usage text lives in cli-help.ts, which pulls the full command schema surface.
// Callers load it lazily so plain command invocations never parse the help text.
export async function usage(): Promise<string> {
  const { buildUsageText } = await import('../../commands/schema/cli-help.ts');
  return buildUsageText();
}

export async function usageForCommand(command: string): Promise<string | null> {
  const { buildCommandUsageText } = await import('../../commands/schema/cli-help.ts');
  return buildCommandUsageText(normalizeCommandAlias(command));
}

/**
 * What a help read for an unknown name prints after its error line: the short
 * pointer when the suggestion names one command, the root decision card when it
 * lists several candidates or none.
 */
export async function usageForUnknownCommand(command: string): Promise<string> {
  if (hasSingleCommandSuggestion(command)) return UNKNOWN_COMMAND_POINTER;
  return `${await usage()}\n`;
}

/** The one-line synopsis of a command or alias, or `null` for an unknown or retired name. */
export async function commandSynopsis(command: string): Promise<string | null> {
  const { buildCommandSynopsis } = await import('../../commands/schema/cli-help.ts');
  try {
    return buildCommandSynopsis(normalizeCommandAlias(command));
  } catch (error) {
    if (error instanceof AppError) return null;
    throw error;
  }
}

function normalizeCommandAlias(command: string): string {
  const retiredMessage = retiredCliCommandMessage(command);
  if (retiredMessage) throw new AppError('INVALID_ARGS', retiredMessage);
  return normalizeCliCommandAlias(command);
}
