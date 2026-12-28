import type { CliFlags } from '@agent-device/contracts/command';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { MAX_ARMABLE_WAIT_WINDOW_MS } from '@agent-device/command-registry/timeout-policy';
import type { WaitCommandOptions } from '@agent-device/contracts/client';
import {
  parseWaitPositionals,
  waitBudgetRefusal,
} from '@agent-device/command-registry/wait-positionals';
import type { WaitParsed } from '@agent-device/command-registry/wait-positionals';
import { SELECTOR_SNAPSHOT_FLAGS } from '@agent-device/command-registry/flag-groups';
import type { CommandResultMap } from '@agent-device/command-registry/command-result';
import { AppError } from '@agent-device/kernel/errors';
import { isValidSelectorExpression } from '@agent-device/selectors';
import {
  booleanField,
  constSchema,
  enumField,
  integerField,
  snapshotDepthField,
  numberSchema,
  objectSchema,
  stringField,
  stringSchema,
} from '../command-input.ts';
import {
  direct,
  optionalNumber,
  selectionOptionsFromFlags,
  selectorSnapshotOptionsFromFlags,
} from '../cli-grammar/common.ts';
import type { CliReader, CommandInput, DaemonWriter } from '../cli-grammar/types.ts';
import type { JsonSchema } from '../command-contract.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';
import { WAIT_KIND_VALUES } from './wait-command-contract.ts';
import { absenceCaptureOptionRefusal } from '@agent-device/selectors/absence-observation';
import { absenceCaptureOptionError } from '@agent-device/selectors/absence-observation-errors';

const WAIT_COMMAND_NAME = 'wait';

/**
 * This family's advertised MCP `outputSchema`, keyed by daemon command name and projected into
 * the command map by `command-output-schemas.ts`. Non-strict like every other entry: no
 * `additionalProperties: false`, so additive response fields keep validating. `wait` does not
 * carry the post-action observation trait (#1652): its descriptor declares no post-action
 * observation, so no settle-graft copy applies here.
 */
export const WAIT_COMMAND_OUTPUT_SCHEMAS = {
  // packages/contracts/src/wait.ts — compact public daemon projection.
  wait: objectSchema(
    {
      waitedMs: numberSchema(),
      kind: constSchema('selector'),
      text: stringSchema(),
      selector: stringSchema(),
      captures: numberSchema(),
      nodeCount: numberSchema(),
      hint: stringSchema(),
      warning: stringSchema(),
    },
    ['waitedMs'],
  ),
} satisfies Pick<Record<keyof CommandResultMap, JsonSchema>, 'wait'>;

const waitCommandDescription = `Wait for a duration, text, snapshot ref, selector to appear, selector or text to be strictly absent, or stable UI. Fixed waits and explicit timeouts can be at most ${MAX_ARMABLE_WAIT_WINDOW_MS} ms. Text matches a label, identifier, or value. An editable field never matches by its current value or by a label that only repeats it, so text you typed does not satisfy it. The strict absence target requires zero matches. Stable waits until the UI stays quiet for the requested window. Use it instead of polling with snapshot to verify results such as text appearing after a network call.`;

const waitCommandMetadata = defineFieldCommandMetadata(WAIT_COMMAND_NAME, waitCommandDescription, {
  kind: enumField(WAIT_KIND_VALUES),
  durationMs: integerField(),
  text: stringField(),
  ref: stringField(),
  selector: stringField(),
  absent: stringField(),
  absentText: stringField(),
  stable: booleanField(),
  quietMs: integerField(),
  timeoutMs: integerField(),
  depth: snapshotDepthField(),
  scope: stringField(),
  raw: booleanField(),
});

const waitCliSchema = {
  usageOverride:
    'wait <ms>|text <text>|@ref|<selector>|absent text <text> [timeoutMs]|absent <selector> [timeoutMs]|stable [quietMs] [timeoutMs]',
  usageFlags: ['timeoutMs'],
  positionalArgs: ['durationOrSelector', 'timeoutMs?'],
  allowsExtraPositionals: true,
  allowedFlags: [...SELECTOR_SNAPSHOT_FLAGS, 'timeoutMs'],
  explicitOnlyFlags: ['timeoutMs'],
} as const;

export const waitCliReader: CliReader = (positionals, flags) =>
  readWaitOptionsFromPositionals(positionals, flags);

export const waitDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.wait, (input) => {
  const refusal = waitBudgetRefusal(input.durationMs) ?? waitBudgetRefusal(input.timeoutMs);
  if (refusal) throw new AppError('INVALID_ARGS', refusal.message);
  return waitPositionals(input);
});

export const waitCommandFacet = defineCommandFacet({
  name: WAIT_COMMAND_NAME,
  effect: 'write',
  text: {
    summary: 'Wait for a duration, text, selector, strict absence, or stable UI',
    searchHint: 'disappear sleep assert visible',
    cliDetail: `A fixed wait takes one nonnegative duration in milliseconds, as in wait 1500. A ref accepts one optional nonnegative timeout in milliseconds, as in wait @e12 2000. Use wait text 0042 to match the text "0042". Add a timeout after the text, for example wait text 0042 2500, or pass --timeout 2500. The text wait matches a substring. In .ad scripts, wait text @e12-s3 searches for the full string, while wait @e12-s3 replays against @e12. To wait for text to disappear, use wait absent text "Refreshing content" (or an exact selector such as wait absent 'text="Refreshing content"'). The wait stable durations are nonnegative milliseconds: in wait stable 500 2000 (or wait stable 500 --timeout 2000), the quiet window is 500 ms and the timeout is 2000 ms. wait stable requires quietMs before --timeout.`,
  },
  metadata: waitCommandMetadata,
  run: (client, { kind: _kind, ...options }) => client.command.wait(options as WaitCommandOptions),
  cliSchema: waitCliSchema,
  cliReader: waitCliReader,
  daemonWriter: waitDaemonWriter,
});

function readWaitOptionsFromPositionals(
  positionals: string[],
  flags: CliFlags,
): WaitCommandOptions {
  const parsed = parseWaitPositionals(positionals);
  if (!parsed) {
    throw new AppError(
      'INVALID_ARGS',
      'wait requires <ms>, text <text>, @ref, <selector> [timeoutMs], absent text <text> [timeoutMs], absent <selector> [timeoutMs], or stable [quietMs] [timeoutMs].',
    );
  }
  const base = {
    ...selectionOptionsFromFlags(flags),
    ...selectorSnapshotOptionsFromFlags(flags),
  };
  if (parsed.kind === 'invalid') throw new AppError('INVALID_ARGS', parsed.message);
  const timeoutMs = resolveWaitFlagTimeout(flags.timeoutMs, parsed);
  switch (parsed.kind) {
    case 'absent':
      return readAbsentWaitOptions(base, parsed, timeoutMs);
    case 'absent-text': {
      const refusedOption = absenceCaptureOptionRefusal(base);
      if (refusedOption) throw absenceCaptureOptionError(refusedOption, 'wait');
      return { ...base, absentText: parsed.text, ...readTimeoutOption(timeoutMs) };
    }
    case 'sleep':
      return { ...base, durationMs: parsed.durationMs };
    case 'text':
      return readTextWaitOptions(base, parsed, timeoutMs);
    case 'ref':
      return { ...base, ref: parsed.rawRef, ...readTimeoutOption(timeoutMs) };
    case 'stable':
      return {
        ...base,
        stable: true,
        ...readQuietOption(parsed.quietMs),
        ...readTimeoutOption(timeoutMs),
      };
    case 'selector':
      return {
        ...base,
        selector: parsed.selectorExpression,
        ...readTimeoutOption(timeoutMs),
      };
    default:
      return assertNever(parsed);
  }
}

function resolveWaitFlagTimeout(
  flagTimeoutMs: number | undefined,
  parsed: Exclude<WaitParsed, { kind: 'invalid' }>,
): number | null {
  if (parsed.kind === 'sleep') {
    if (flagTimeoutMs !== undefined) {
      throw new AppError(
        'INVALID_ARGS',
        'wait <ms> takes one duration in milliseconds and does not accept --timeout.',
      );
    }
    return null;
  }
  if (flagTimeoutMs === undefined) return parsed.timeoutMs;
  if (parsed.timeoutMs !== null && parsed.timeoutMs !== flagTimeoutMs) {
    throw new AppError(
      'INVALID_ARGS',
      `Conflicting wait timeout: positional ${parsed.timeoutMs} ms and --timeout ${flagTimeoutMs} ms. Pass only one.`,
    );
  }
  return flagTimeoutMs;
}

type WaitCliBaseOptions = ReturnType<typeof selectionOptionsFromFlags> &
  ReturnType<typeof selectorSnapshotOptionsFromFlags>;

function readAbsentWaitOptions(
  base: WaitCliBaseOptions,
  parsed: Extract<WaitParsed, { kind: 'absent' }>,
  timeoutMs: number | null,
): WaitCommandOptions {
  const refusedOption = absenceCaptureOptionRefusal(base);
  if (refusedOption) throw absenceCaptureOptionError(refusedOption, 'wait');
  return {
    ...base,
    absent: parsed.selectorExpression,
    ...readTimeoutOption(timeoutMs),
  };
}

function readTextWaitOptions(
  base: WaitCliBaseOptions,
  parsed: Extract<WaitParsed, { kind: 'text' }>,
  timeoutMs: number | null,
): WaitCommandOptions {
  if (!parsed.text) throw new AppError('INVALID_ARGS', 'wait requires text.');
  return { ...base, text: parsed.text, ...readTimeoutOption(timeoutMs) };
}

// fallow-ignore-next-line complexity
function waitPositionals(input: CommandInput): string[] {
  const { durationMs, text, ref, selector, absent, absentText, quietMs, timeoutMs } = input;
  const stable = input.stable === true;
  const timeout = optionalNumber(timeoutMs);
  const [target, ...otherTargets] = [
    durationMs !== undefined && [String(durationMs)],
    text !== undefined && ['text', text, ...timeout],
    ref !== undefined && [ref, ...timeout],
    selector !== undefined && [selector, ...timeout],
    absent !== undefined && ['absent', absent, ...timeout],
    absentText !== undefined && ['absent', 'text', String(absentText), ...timeout],
    stable && ['stable', ...optionalNumber(quietMs), ...timeout],
  ].filter((positionals) => positionals !== false);
  if (!target || otherTargets.length > 0) {
    throw new AppError(
      'INVALID_ARGS',
      'wait command requires exactly one of durationMs, text, ref, selector, absent, absentText, or stable.',
    );
  }
  if (absentText !== undefined) {
    const refusedOption = absenceCaptureOptionRefusal(input);
    if (refusedOption) throw absenceCaptureOptionError(refusedOption, 'wait');
  }
  if (absent !== undefined) {
    const refusedOption = absenceCaptureOptionRefusal(input);
    if (refusedOption) throw absenceCaptureOptionError(refusedOption, 'wait');
    if (!isValidSelectorExpression(absent)) {
      throw new AppError('INVALID_ARGS', `Invalid wait absent selector: ${absent}`);
    }
  }
  if (selector !== undefined && !isValidSelectorExpression(selector)) {
    throw new AppError('INVALID_ARGS', `Invalid wait selector: ${selector}`);
  }
  if (stable && quietMs === undefined && timeoutMs !== undefined) {
    throw new AppError('INVALID_ARGS', 'wait stable requires quietMs before timeoutMs.');
  }
  return target;
}

function readTimeoutOption(timeoutMs: number | null): { timeoutMs?: number } {
  return timeoutMs === null ? {} : { timeoutMs };
}

function readQuietOption(quietMs: number | null): { quietMs?: number } {
  return quietMs === null ? {} : { quietMs };
}

function assertNever(value: never): never {
  throw new Error(`Unsupported wait positional target: ${String(value)}`);
}
