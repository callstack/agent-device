import { deriveStructuredBatchCommandNames } from './derive.ts';
import { commandDescriptors } from './registry.ts';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { normalizeBatchCommandName } from '@agent-device/contracts/input-validation';

export { normalizeBatchCommandName };

/**
 * The exact set of command names exposed through `batch`, as a narrow union.
 *
 * DERIVED from the command-descriptor registry (ADR 0008, "One declaration
 * site"): the registry is now `as const` (#910), so each entry keeps its literal `name` and
 * literal `batchable`. Extracting the entries whose `batchable` is `true` and
 * indexing their `name` reconstructs this union from the same single source the
 * runtime allowlist below is built from — no hand-maintained list to drift. The
 * downstream contracts (`BatchCommandName` in `commands/batch/projection.ts` and
 * its `satisfies readonly DaemonCommandName[]` guard) are still enforced by `tsc`.
 */
export type StructuredBatchCommandName = Extract<
  (typeof commandDescriptors)[number],
  { batchable: true }
>['name'];

/** Why `batch` refuses a step's shape before running any step. */
export const BATCH_STEP_REASONS = {
  // A batch step asked `fill` to read its text from stdin, which a step does not have. Run that
  // fill on its own with `--text-stdin`.
  fillTextStdin: { reason: 'fill_text_stdin_in_batch' },
} as const satisfies ReasonTable<'batch'>;

/**
 * The structured-batch allowlist, BUILT from the command-descriptor registry
 * (the `batchable` flag) rather than hand-maintained. {@link deriveStructuredBatchCommandNames}
 * folds over the registry as `readonly CommandDescriptor[]`, so it returns
 * `string[]`; the cast re-applies the narrow {@link StructuredBatchCommandName}
 * union (which derives from the same `batchable: true` entries). The parity test
 * guards the wiring (the exported value equals the derived fold).
 */
export const STRUCTURED_BATCH_COMMAND_NAMES: readonly StructuredBatchCommandName[] =
  deriveStructuredBatchCommandNames(commandDescriptors) as readonly StructuredBatchCommandName[];

const BATCH_BLOCKED_COMMANDS: ReadonlySet<string> = new Set(['batch', 'replay']);

export const BATCH_DAEMON_STEP_KEYS = [
  'command',
  'positionals',
  'input',
  'flags',
  'runtime',
] as const;

export const INHERITED_PARENT_FLAG_KEYS = [
  'platform',
  'target',
  'device',
  'udid',
  'serial',
  'verbose',
  'out',
  // A session-open opt-in the parent flow request carries down to its dispatched opens
  // (replay steps and batch steps alike); a step's own recorded flag wins.
  'testIme',
] as const;

/**
 * The refusal below names the rejected command but never stated the boundary, so it was only
 * discoverable by trial (#2062). Surface-neutral by design — this default reaches the MCP and
 * Node readers, whose batch step schema already enumerates the accepted commands in its
 * `command` enum; the CLI attaches its terminal recovery via the `hint` parameter at its own
 * admission. NOT the place for the roster itself: the enumerated roster buries the recovery step
 * and bloats every refusal, and recovery hints stay compact on purpose.
 */
export const BATCH_AVAILABLE_COMMANDS_HINT =
  'Session, daemon, connection, and host tooling commands are excluded from batch — they own ' +
  'lifecycle a batch cannot carry — and batch and replay never nest. Run an excluded command on ' +
  'its own; every other device command is available as a step.';

const structuredBatchCommandNames = new Set<string>(STRUCTURED_BATCH_COMMAND_NAMES);

function isStructuredBatchCommandName(command: string): command is StructuredBatchCommandName {
  return structuredBatchCommandNames.has(command);
}

/**
 * The command a raw step value will RUN as, or undefined.
 *
 * Every caller that decides something about a step — the readers below, and the
 * model-facing admission boundary in `mcp/command-tools.ts` — must resolve the
 * name through THIS function, because a step is normalized before it runs:
 * a caller matching the raw value exactly would see ` SNAPSHOT ` as no command
 * at all, while the reader resolves it to `snapshot` and runs it. Admission
 * checking one command while the daemon runs another is the whole failure, so
 * the read below is this function plus an error rather than a second copy.
 */
export function resolveStructuredBatchCommandName(
  command: unknown,
): StructuredBatchCommandName | undefined {
  const normalized = normalizeBatchCommandName(command);
  return isStructuredBatchCommandName(normalized) ? normalized : undefined;
}

export function readStructuredBatchCommandName(
  command: unknown,
  stepNumber: number,
  hint: string = BATCH_AVAILABLE_COMMANDS_HINT,
): StructuredBatchCommandName {
  const resolved = resolveStructuredBatchCommandName(command);
  if (resolved !== undefined) return resolved;
  throw new AppError(
    'INVALID_ARGS',
    `Batch step ${stepNumber} command is not available through command batch: ${String(command)}`,
    { hint },
  );
}

export function assertBatchRuntimeCommandAllowed(command: string, stepNumber: number): void {
  if (BATCH_BLOCKED_COMMANDS.has(command)) {
    throw new AppError('INVALID_ARGS', `Batch step ${stepNumber} cannot run ${command}.`);
  }
}
