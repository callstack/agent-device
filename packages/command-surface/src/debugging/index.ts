import { AppError } from '@agent-device/kernel/errors';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import type { FlagKey } from '@agent-device/command-registry/flag-types';
import type { DebugCrashesResult, DebugSymbolsResult } from '@agent-device/contracts/observability';
import { enumField, optionField, requiredField, stringField } from '../command-input.ts';
import { defineCommandFacet, defineCommandFamilyFromFacets } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';
import { commonInputFromFlags } from '../cli-grammar/common.ts';
import type { CliReader } from '../cli-grammar/types.ts';

const DEBUG_COMMAND_NAME = 'debug';
const DEBUG_ACTION_VALUES = ['symbols', 'crashes'] as const;
type DebugAction = (typeof DEBUG_ACTION_VALUES)[number];

const debugCommandDescription =
  'Symbolicate Apple crash artifacts with matching dSYM UUIDs or list and pull Apple crash and Jetsam reports from physical devices and simulators.';

export const debugCommandMetadata = defineFieldCommandMetadata(
  DEBUG_COMMAND_NAME,
  debugCommandDescription,
  {
    action: requiredField(enumField(DEBUG_ACTION_VALUES)),
    artifact: stringField('Apple crash artifact path (.ips, .crash, or .log).'),
    dsym: stringField('Path to a matching .dSYM bundle.'),
    searchPath: stringField('Directory to scan for matching .dSYM bundles.'),
    out: stringField(
      'Output path for the symbolicated artifact or output directory for pulled crash reports.',
    ),
    match: optionField('match'),
    includeJetsam: optionField('includeJetsam'),
    since: optionField('since'),
    limit: optionField('limit'),
  },
);

const DEBUG_FLAGS_BY_ACTION: Readonly<Record<DebugAction, readonly FlagKey[]>> = {
  symbols: ['artifact', 'dsym', 'searchPath', 'out'],
  crashes: ['match', 'includeJetsam', 'since', 'limit', 'out'],
};

const DEBUG_ALLOWED_FLAGS: readonly FlagKey[] = [
  ...new Set(Object.values(DEBUG_FLAGS_BY_ACTION).flat()),
];

const debugCliSchema = {
  usageOverride:
    'debug symbols --artifact <crash.ips|crash.log> (--dsym <App.dSYM> | --search-path <dir>) [--out <symbolicated>] | debug crashes [--udid <id> | --device <name>] [--match <pattern>] [--include-jetsam] [--since <iso>] [--limit <n>] [--out <dir>]',
  usageFlags: [],
  listUsageOverride: 'debug symbols|crashes',
  positionalArgs: ['symbols|crashes'],
  allowedFlags: DEBUG_ALLOWED_FLAGS,
  flagsByAction: DEBUG_FLAGS_BY_ACTION,
  explicitOnlyFlags: ['udid', 'device'],
} as const satisfies CommandSchemaOverride;

export const debugCliReader: CliReader = (positionals, flags) => {
  const action = readDebugAction(positionals[0]);
  if (action === 'crashes') {
    return {
      ...commonInputFromFlags(flags),
      action,
      match: flags.match,
      includeJetsam: flags.includeJetsam,
      since: flags.since,
      limit: flags.limit,
      out: flags.out,
    };
  }
  return {
    ...commonInputFromFlags(flags),
    action,
    artifact: flags.artifact,
    dsym: flags.dsym,
    searchPath: flags.searchPath,
    out: flags.out,
  };
};

export const debugCommandFacet = defineCommandFacet({
  name: DEBUG_COMMAND_NAME,
  effect: 'write',
  text: {
    summary: 'Inspect Apple crash reports and symbols',
    searchHint: 'report ips jetsam',
  },
  metadata: debugCommandMetadata,
  run: async (client, input): Promise<DebugSymbolsResult | DebugCrashesResult> => {
    if (input.action === 'crashes') {
      const { artifact: _artifact, dsym: _dsym, searchPath: _searchPath, ...crashesInput } = input;
      return await client.debug.crashes({ ...crashesInput, action: 'crashes' });
    }
    if (typeof input.artifact !== 'string' || input.artifact.length === 0) {
      throw new AppError('INVALID_ARGS', 'debug symbols requires --artifact.');
    }
    const {
      match: _match,
      includeJetsam: _includeJetsam,
      since: _since,
      limit: _limit,
      ...symbolsInput
    } = input;
    return await client.debug.symbols({
      ...symbolsInput,
      action: 'symbols',
      artifact: input.artifact,
    });
  },
  cliSchema: debugCliSchema,
  cliReader: debugCliReader,
});

export const debuggingCommandFamily = defineCommandFamilyFromFacets({
  name: 'debugging',
  commands: [debugCommandFacet],
});

function readDebugAction(value: string | undefined): DebugAction {
  if (value === 'symbols' || value === 'crashes') return value;
  throw new AppError(
    'INVALID_ARGS',
    'debug supports only symbols and crashes; use logs, network, perf, record, trace, or react-devtools for other diagnostics',
  );
}
