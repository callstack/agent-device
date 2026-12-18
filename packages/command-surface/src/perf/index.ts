import type { PerfOptions } from '@agent-device/contracts/client';
import { AppError } from '@agent-device/kernel/errors';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import type { FlagKey } from '@agent-device/command-registry/flag-types';
import { enumField, requiredField, stringField } from '../command-input.ts';
import { defineCommandFacet, defineCommandFamilyFromFacets } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';
import {
  isPerfAction,
  isPerfArea,
  isPerfKind,
  isRemovedAggregatePerfToken,
  isPerfSubject,
  PERF_ACTION_ERROR_MESSAGE,
  PERF_ACTION_VALUES,
  PERF_AGGREGATE_REMOVED_ERROR_MESSAGE,
  PERF_AREA_ERROR_MESSAGE,
  PERF_AREA_VALUES,
  PERF_KIND_ERROR_MESSAGE,
  PERF_KIND_VALUES,
  PERF_SUBJECT_ERROR_MESSAGE,
  PERF_SUBJECT_VALUES,
  type PerfAction,
  type PerfArea,
  type PerfKind,
  type PerfSubject,
} from '@agent-device/contracts/observability';
import { commonInputFromFlags, direct, optionalString } from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';

const PERF_COMMAND_NAME = 'perf';

const perfCommandDescription =
  'Collect frame health, memory diagnostics, and platform profiling artifacts with compact agent-readable summaries.';

export const perfCommandMetadata = defineFieldCommandMetadata(
  PERF_COMMAND_NAME,
  perfCommandDescription,
  {
    area: requiredField(enumField(PERF_AREA_VALUES)),
    subject: enumField(PERF_SUBJECT_VALUES),
    action: enumField(PERF_ACTION_VALUES),
    kind: enumField(PERF_KIND_VALUES),
    template: stringField('xctrace template name, for example Time Profiler.'),
    out: stringField('Output artifact path.'),
    tracePath: stringField(
      'Existing local .trace path to report. For a remote report, omit it to use the session capture.',
    ),
  },
);

/**
 * Which `perf` action reads which option. A stop reads no `--template`: the capture keeps the template
 * its start chose. `frames` and `memory sample` read no option.
 */
const PERF_FLAGS_BY_ACTION: Readonly<Record<string, readonly FlagKey[]>> = {
  frames: [],
  'memory sample': [],
  'memory snapshot': ['kind', 'out'],
  'cpu profile start': ['kind', 'perfTemplate', 'out'],
  'cpu profile stop': ['kind', 'out'],
  'cpu profile report': ['kind', 'perfTemplate', 'out'],
  'trace start': ['kind', 'perfTemplate', 'out'],
  'trace stop': ['kind', 'out'],
};

const perfCliSchema = {
  usageOverride:
    'perf frames --json\n  agent-device perf memory sample --json\n  agent-device perf memory snapshot [--kind android-hprof|memgraph|memory-report] [--out <path>]\n  agent-device perf cpu profile start --kind xctrace [--template <name>] --out <profile.trace>\n  agent-device perf cpu profile start --kind simpleperf --out <cpu.perf.data>\n  agent-device perf cpu profile stop [--kind xctrace|simpleperf] [--out <path>]\n  agent-device perf cpu profile report [--kind xctrace|simpleperf] [--template <name>] [--out <report.json>]\n  agent-device perf trace start --kind xctrace [--template <name>] --out <path>\n  agent-device perf trace start --kind perfetto [--out <path>]\n  agent-device perf trace stop [--kind xctrace|perfetto] [--out <path>]\n\n  Aggregate perf was removed in 0.21. Use one of the explicit forms above.',
  usageFlags: [],
  listUsageOverride: 'perf',
  positionalArgs: ['area', 'subjectOrAction?', 'action?'],
  allowedFlags: [...new Set(Object.values(PERF_FLAGS_BY_ACTION).flat())],
  flagsByAction: PERF_FLAGS_BY_ACTION,
} as const satisfies CommandSchemaOverride;

export const perfCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  ...readPerfPositionals(positionals, {
    kind: readPerfKindFlag(flags.kind),
    template: flags.perfTemplate,
    out: flags.out,
  }),
});

export const perfDaemonWriter: DaemonWriter = direct(PERF_COMMAND_NAME, (input) =>
  perfPositionals(input as PerfOptions),
);

export const perfCommandFacet = defineCommandFacet({
  name: PERF_COMMAND_NAME,
  effect: 'write',
  text: {
    summary: 'Check frames, memory, or native profiles',
    searchHint: 'performance fps profile',
    cliDetail:
      'Use perf frames for bounded frame-health evidence and perf memory sample for a compact process-memory reading. On local iOS simulators and macOS, process sampling and captures target the resolved app executable and exclude other copies with the same name. On Limrun iOS, memory reads select the session app by bundle ID. Apple xctrace and Android Simpleperf/Perfetto captures keep raw artifacts on disk; report produces bounded agent-readable evidence. Specify --kind at start. Stop uses the active capture kind, and report uses the last stopped CPU profile in this session. An explicit kind must match. Stop the active capture before reporting. When the device cannot run a perf form, the error hint and details.supportedOn name the device groups that can. For React render performance, run agent-device react-devtools profile start before the interaction and react-devtools profile stop after it.',
    mcpDetail:
      'For CPU profiles, start and stop write the raw artifact while report writes a compact summary for readable native CPU evidence. Set kind at start. Stop and report can reuse the session capture kind. Profiling output is evidence only: compact state, artifact path, and size.',
  },
  metadata: perfCommandMetadata,
  run: (client, input) => client.observability.perf(input),
  cliSchema: perfCliSchema,
  cliReader: perfCliReader,
  daemonWriter: perfDaemonWriter,
});

export const perfCommandFamily = defineCommandFamilyFromFacets({
  name: 'perf',
  commands: [perfCommandFacet],
});

function perfPositionals(input: PerfOptions): string[] {
  const area = input.area;
  if (area === 'cpu') {
    return nativePerfPositionals(
      [...optionalString(area), ...optionalString(input.subject), ...optionalString(input.action)],
      input,
    );
  }
  if (area === 'trace') {
    return nativePerfPositionals([...optionalString(area), ...optionalString(input.action)], input);
  }
  return [...optionalString(area), ...optionalString(input.action)];
}

function nativePerfPositionals(base: string[], input: PerfOptions): string[] {
  const positionals = [...base];
  if (input.kind || input.template || input.out || input.tracePath) {
    positionals.push(input.kind ?? '');
  }
  if (input.template || input.out || input.tracePath) {
    positionals.push(input.template ?? '');
  }
  if (input.out || input.tracePath) {
    positionals.push(input.out ?? '');
  }
  if (input.tracePath) {
    positionals.push(input.tracePath);
  }
  return positionals;
}

function readPerfPositionals(
  positionals: string[],
  flags: Pick<PerfOptions, 'kind' | 'template' | 'out'> = {},
): Pick<PerfOptions, 'area' | 'subject' | 'action' | 'kind' | 'template' | 'out'> {
  const area = readPerfArea(positionals[0]);
  if (area === 'cpu') {
    return {
      area,
      subject: readPerfSubject(positionals[1]),
      action: readPerfAction(positionals[2]),
      kind: readPerfKind(flags.kind),
      template: flags.template,
      out: flags.out,
    };
  }
  if (area === 'trace') {
    return {
      area,
      action: readPerfAction(positionals[1]),
      kind: readPerfKind(flags.kind),
      template: flags.template,
      out: flags.out,
    };
  }
  const action = readPerfAction(positionals[1]);
  const kind = readPerfKind(flags.kind);
  validateObservationPerfFlags(area, action, kind, flags.out);
  return {
    area,
    action,
    kind,
    out: flags.out,
  };
}

function validateObservationPerfFlags(
  area: 'frames' | 'memory',
  action: PerfAction | undefined,
  kind: PerfKind | undefined,
  out: string | undefined,
): void {
  if (area === 'frames') {
    if (kind !== undefined) {
      throw new AppError('INVALID_ARGS', '--kind is only supported with perf memory snapshot');
    }
    if (out !== undefined) {
      throw new AppError(
        'INVALID_ARGS',
        '--out is only supported with perf memory snapshot, perf cpu profile, or perf trace',
      );
    }
  }
  if (area === 'memory') {
    if (action !== 'snapshot' && kind !== undefined) {
      throw new AppError('INVALID_ARGS', '--kind is only supported with perf memory snapshot');
    }
    if (action !== 'snapshot' && out !== undefined) {
      throw new AppError('INVALID_ARGS', '--out is only supported with perf memory snapshot');
    }
  }
}

function readPerfArea(value: string | undefined): PerfArea {
  const normalized = value?.toLowerCase();
  if (isRemovedAggregatePerfToken(normalized)) {
    throw new AppError('INVALID_ARGS', PERF_AGGREGATE_REMOVED_ERROR_MESSAGE);
  }
  if (isPerfArea(normalized)) return normalized;
  throw new AppError('INVALID_ARGS', PERF_AREA_ERROR_MESSAGE);
}

function readPerfAction(value: string | undefined): PerfAction | undefined {
  if (value === undefined) return undefined;
  const normalized = value.toLowerCase();
  if (isPerfAction(normalized)) return normalized;
  throw new AppError('INVALID_ARGS', PERF_ACTION_ERROR_MESSAGE);
}

function readPerfSubject(value: string | undefined): PerfSubject {
  const normalized = value?.toLowerCase();
  if (normalized !== undefined && isPerfSubject(normalized)) return normalized;
  throw new AppError('INVALID_ARGS', PERF_SUBJECT_ERROR_MESSAGE);
}

function readPerfKind(value: string | undefined): PerfKind | undefined {
  if (value === undefined) return undefined;
  const normalized = value.toLowerCase();
  if (isPerfKind(normalized)) return normalized;
  throw new AppError('INVALID_ARGS', PERF_KIND_ERROR_MESSAGE);
}

function readPerfKindFlag(value: unknown): PerfKind | undefined {
  return typeof value === 'string' ? readPerfKind(value) : undefined;
}
