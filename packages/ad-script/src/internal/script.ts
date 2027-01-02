import type { ReplayScriptMetadata } from '@agent-device/contracts/replay-script-data';
import { AppError } from '@agent-device/kernel/errors';
import { recordingQualityInputToExportQuality } from '@agent-device/contracts/recording';
import {
  describeReplayGestureArityError,
  describeReplayGestureFlagError,
} from '@agent-device/gestures/gesture-normalization';
import {
  RETIRED_SCREENSHOT_MAX_SIZE,
  readScreenshotScriptFlag,
} from '@agent-device/contracts/capture';
import {
  isDeviceTarget,
  PLATFORM_SELECTORS,
  type PlatformSelector,
} from '@agent-device/kernel/device';
import { parseReplayOpenFlags } from './open-script.ts';
import type { SessionAction } from '@agent-device/contracts/session';
import {
  formatCommandName,
  isClickLikeCommand,
  parseNonNegativeIntToken,
  parseReplayCommandFlags,
  parseReplaySeriesFlags,
  parseReplayRuntimeFlags,
  stripRecordedRefGeneration,
  stripWaitRefGeneration,
} from './script-utils.ts';
import {
  parseMultiTargetAnnotationCommentLine,
  parseTargetAnnotationCommentLine,
} from './target-annotation-serde.ts';

/**
 * The `.ad` script env/var key shape: uppercase letters, digits, and
 * underscores, leading with a letter or underscore. Canonical here because
 * `env KEY=VALUE` directive parsing is script grammar; the sibling
 * `vars.ts` (runtime `${VAR}` resolution) imports it directly, and
 * `recorded-input.ts` imports it directly rather than duplicating the rule.
 */
export const REPLAY_VAR_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;

// Replay metadata `context platform=` lines support every accepted `--platform`
// selector except 'web' (not yet a supported replay target). Legacy `ios`/`macos`
// and the collapsed `apple` selector all resolve through the same device-selection
// path — keep the type and the runtime allow-list derived from the canonical
// PLATFORM_SELECTORS source.
type ReplayScriptPlatform = Exclude<PlatformSelector, 'web'>;

export const REPLAY_METADATA_PLATFORMS = PLATFORM_SELECTORS.filter(
  (p): p is ReplayScriptPlatform => p !== 'web',
);

// Consume quoted values as a unit so a device label can contain text like "timeout=1".
const CONTEXT_FIELD_RE = /\s([^\s=]+)=("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S*)/g;

export type ParsedReplayScript = {
  actions: SessionAction[];
  actionLines: number[];
};

type PendingTargetAnnotation =
  | { kind: 'single'; evidence: NonNullable<SessionAction['targetEvidence']>; line: number }
  | { kind: 'multiple'; evidence: NonNullable<SessionAction['targetEvidences']>; line: number };

// fallow-ignore-next-line complexity
export function parseReplayScriptDetailed(script: string): ParsedReplayScript {
  const actions: SessionAction[] = [];
  const actionLines: number[] = [];
  const lines = script.split(/\r?\n/);
  let sawAction = false;
  let pending: PendingTargetAnnotation | undefined;

  const rejectUnbound = (
    annotation: PendingTargetAnnotation,
    index: number,
    why: string,
  ): never => {
    const tag = annotation.kind === 'multiple' ? 'targets-v1' : 'target-v1';
    throw new AppError(
      'INVALID_ARGS',
      `${tag} annotation on line ${annotation.line} must be immediately followed by its action line (line ${index + 1} ${why}).`,
    );
  };

  for (const [index, rawLine] of lines.entries()) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      if (pending) rejectUnbound(pending, index, 'is blank');
      continue;
    }
    if (trimmed.startsWith('#')) {
      const multiAnnotation = parseMultiTargetAnnotationCommentLine(trimmed);
      if (multiAnnotation.kind === 'v1') {
        if (pending) rejectUnbound(pending, index, 'is another target annotation');
        pending = { kind: 'multiple', evidence: multiAnnotation.evidence, line: index + 1 };
        continue;
      }
      const annotation = parseTargetAnnotationCommentLine(trimmed);
      if (annotation.kind === 'v1') {
        if (pending) rejectUnbound(pending, index, 'is another target annotation');
        pending = { kind: 'single', evidence: annotation.evidence, line: index + 1 };
        continue;
      }
      // An ordinary or future-target-vN comment still counts as an
      // intervening line for a pending annotation.
      if (pending) rejectUnbound(pending, index, 'is a comment');
      continue;
    }
    if (isReplayEnvLine(trimmed)) {
      if (pending) rejectUnbound(pending, index, 'is an env directive');
      if (sawAction) {
        throw new AppError(
          'INVALID_ARGS',
          `env directives must precede all actions (line ${index + 1}).`,
        );
      }
      continue;
    }
    const parsed = parseReplayScriptLine(trimmed, index + 1);
    if (!parsed) {
      if (pending) rejectUnbound(pending, index, 'did not parse as an action');
      continue;
    }
    const gestureArityError = describeReplayGestureArityError(
      parsed.command,
      parsed.positionals,
      `line ${index + 1}`,
    );
    if (gestureArityError) throw new AppError('INVALID_ARGS', gestureArityError);
    const gestureFlagError = describeReplayGestureFlagError(
      parsed.command,
      parsed.positionals,
      parsed.flags,
      `line ${index + 1}`,
    );
    if (gestureFlagError) throw new AppError('INVALID_ARGS', gestureFlagError);
    if (pending) {
      if (pending.kind === 'single') parsed.targetEvidence = pending.evidence;
      else parsed.targetEvidences = pending.evidence;
      pending = undefined;
    }
    actions.push(parsed);
    actionLines.push(index + 1);
    sawAction = true;
  }
  if (pending) {
    const tag = pending.kind === 'multiple' ? 'targets-v1' : 'target-v1';
    throw new AppError(
      'INVALID_ARGS',
      `${tag} annotation on line ${pending.line} must be immediately followed by its action line (end of script reached).`,
    );
  }
  return { actions, actionLines };
}

export function readReplayScriptMetadata(script: string): ReplayScriptMetadata {
  const lines = script.split(/\r?\n/);
  const metadata: ReplayScriptMetadata = {};
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    if (isReplayEnvLine(trimmed)) {
      ingestEnvLine(metadata, trimmed, index + 1);
      continue;
    }
    if (!/^context\s/.test(trimmed)) break;
    for (const field of trimmed.matchAll(CONTEXT_FIELD_RE)) {
      ingestContextField(metadata, field[1]!, field[2]!, index + 1);
    }
  }
  return metadata;
}

function ingestContextField(
  metadata: ReplayScriptMetadata,
  key: string,
  value: string,
  lineNumber: number,
): void {
  if (key === 'platform') {
    const platform = REPLAY_METADATA_PLATFORMS.find((candidate) => candidate === value);
    if (platform) assignReplayMetadataValue(metadata, 'platform', platform);
  } else if (key === 'target' && isDeviceTarget(value)) {
    assignReplayMetadataValue(metadata, 'target', value);
  } else if (key === 'timeout' || key === 'retries') {
    const count = parseContextCount(key, value, lineNumber);
    assignReplayMetadataValue(metadata, key === 'timeout' ? 'timeoutMs' : 'retries', count);
  }
}

function parseContextCount(key: 'timeout' | 'retries', value: string, lineNumber: number): number {
  const count = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(count) || (key === 'timeout' && count === 0)) {
    const expected =
      key === 'timeout' ? 'a positive integer in milliseconds' : 'a nonnegative integer';
    throw new AppError(
      'INVALID_ARGS',
      `Invalid context ${key} on line ${lineNumber}. Expected ${expected}.`,
    );
  }
  return count;
}

function isReplayEnvLine(trimmed: string): boolean {
  return trimmed === 'env' || trimmed.startsWith('env ') || trimmed.startsWith('env\t');
}

function parseReplayEnvLine(trimmed: string, lineNumber: number): { key: string; value: string } {
  const body = trimmed.slice(3).replace(/^[\s]+/, '');
  const eqIndex = body.indexOf('=');
  if (eqIndex <= 0) {
    throw new AppError(
      'INVALID_ARGS',
      `Invalid env directive on line ${lineNumber}: expected "env KEY=VALUE".`,
    );
  }
  const key = body.slice(0, eqIndex);
  if (!REPLAY_VAR_KEY_RE.test(key)) {
    throw new AppError(
      'INVALID_ARGS',
      `Invalid env key "${key}" on line ${lineNumber}: keys must be uppercase letters, digits, and underscores (e.g. APP_ID).`,
    );
  }
  if (key.startsWith('AD_')) {
    throw new AppError(
      'INVALID_ARGS',
      `Invalid env key "${key}" on line ${lineNumber}: the AD_* namespace is reserved for built-in variables. Rename ${key} to avoid the AD_ prefix.`,
    );
  }
  const rawValue = body.slice(eqIndex + 1);
  const value = decodeReplayEnvValue(rawValue, lineNumber);
  return { key, value };
}

function decodeReplayEnvValue(raw: string, lineNumber: number): string {
  if (raw.length === 0) return '';
  if (raw.startsWith('"')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== 'string') {
        throw new Error('not a string literal');
      }
      return parsed;
    } catch {
      throw new AppError('INVALID_ARGS', `Invalid quoted env value on line ${lineNumber}.`);
    }
  }
  return raw;
}

function ingestEnvLine(metadata: ReplayScriptMetadata, trimmed: string, lineNumber: number): void {
  const { key, value } = parseReplayEnvLine(trimmed, lineNumber);
  const env = metadata.env ?? {};
  if (Object.prototype.hasOwnProperty.call(env, key)) {
    throw new AppError('INVALID_ARGS', `Duplicate env directive "${key}" on line ${lineNumber}.`);
  }
  env[key] = value;
  metadata.env = env;
}

function assignReplayMetadataValue<Key extends keyof ReplayScriptMetadata>(
  metadata: ReplayScriptMetadata,
  key: Key,
  value: NonNullable<ReplayScriptMetadata[Key]>,
): void {
  const previous = metadata[key];
  if (previous !== undefined) {
    const duplicateMessage =
      previous === value
        ? `Duplicate replay test metadata "${key}" in context header.`
        : `Conflicting replay test metadata "${key}" in context header: ${String(previous)} vs ${String(value)}.`;
    throw new AppError('INVALID_ARGS', duplicateMessage);
  }
  metadata[key] = value;
}

function parseSnapshotDepth(value: string | undefined, lineNumber: number): number {
  const depth = parseNonNegativeIntToken(value?.trim());
  if (depth === null) {
    throw new AppError(
      'INVALID_ARGS',
      `snapshot --depth (-d) on line ${lineNumber} requires a finite, non-negative number.`,
    );
  }
  return depth;
}

// fallow-ignore-next-line complexity
function parseReplayScriptLine(line: string, lineNumber: number): SessionAction | null {
  const { command, args, quoted } = tokenizeReplayAction(line, lineNumber);
  if (command === undefined) return null;

  const action: SessionAction = {
    ts: Date.now(),
    command,
    positionals: [],
    flags: {},
  };

  if (command === 'snapshot') {
    for (let index = 0; index < args.length; index += 1) {
      const token = args[index]!;
      if (token === '-i') {
        action.flags.snapshotInteractiveOnly = true;
        continue;
      }
      if (token === '--raw') {
        action.flags.snapshotRaw = true;
        continue;
      }
      if (token === '--actions') {
        action.flags.snapshotCustomActions = true;
        continue;
      }
      if (token === '--force-full') {
        action.flags.snapshotForceFull = true;
        continue;
      }
      if (token === '-d' || token === '--depth') {
        action.flags.snapshotDepth = parseSnapshotDepth(args[index + 1], lineNumber);
        index += 1;
        continue;
      }
      if (token.startsWith('--depth=')) {
        action.flags.snapshotDepth = parseSnapshotDepth(token.slice('--depth='.length), lineNumber);
        continue;
      }
      if ((token === '-s' || token === '--scope') && index + 1 < args.length) {
        action.flags.snapshotScope = args[index + 1];
        index += 1;
        continue;
      }
    }
    return action;
  }

  if (command === 'open') {
    const parsed = parseReplayOpenFlags(args);
    action.positionals = parsed.positionals;
    Object.assign(action.flags, parsed.flags);
    action.runtime = parsed.runtime;
    return action;
  }

  if (command === 'runtime') {
    const parsed = parseReplayRuntimeFlags(args);
    action.positionals = parsed.positionals;
    Object.assign(action.flags, parsed.flags);
    return action;
  }

  if (isClickLikeCommand(command)) {
    const parsed = parseReplaySeriesFlags(command, args, quoted);
    Object.assign(action.flags, parsed.flags);
    const target = parsed.positionals[0];
    if (target === undefined) return action;
    if (target.startsWith('@')) {
      // Recorded refs may carry a `-s<generation>` pin — strip and IGNORE it
      // (see stripRecordedRefGeneration: generations are session-scoped).
      action.positionals = [stripRecordedRefGeneration(target)];
      if (parsed.positionals[1]) {
        action.result = { refLabel: parsed.positionals[1] };
      }
      return action;
    }
    const maybeX = parsed.positionals[0];
    const maybeY = parsed.positionals[1];
    if (isNumericToken(maybeX) && isNumericToken(maybeY) && parsed.positionals.length >= 2) {
      action.positionals = [maybeX, maybeY];
      return action;
    }
    action.positionals = [parsed.positionals.join(' ')];
    return action;
  }

  if (command === 'fill') {
    const parsed = parseReplaySeriesFlags(command, args, quoted);
    Object.assign(action.flags, parsed.flags);
    if (!hasFillTargetAndText(parsed.positionals)) {
      action.positionals = parsed.positionals;
      return action;
    }
    const [maybeX, maybeY, ...coordinateText] = parsed.positionals;
    if (isNumericToken(maybeX) && isNumericToken(maybeY)) {
      action.positionals = [maybeX, maybeY, coordinateText.join(' ')];
      return action;
    }
    const [target, text, ...textRest] = parsed.positionals;
    if (target.startsWith('@')) {
      const ref = stripRecordedRefGeneration(target);
      if (textRest.length > 0) {
        action.positionals = [ref, textRest.join(' ')];
        action.result = { refLabel: text };
        return action;
      }
      action.positionals = [ref, text];
      return action;
    }
    action.positionals = [target, [text, ...textRest].join(' ')];
    return action;
  }

  if (command === 'get') {
    const { positionals, flags } = parseReplayCommandFlags(command, args, quoted);
    action.flags = flags;
    const [sub, target, label] = positionals;
    if (sub === undefined || target === undefined) {
      action.positionals = positionals;
    } else if (target.startsWith('@')) {
      action.positionals = [sub, stripRecordedRefGeneration(target)];
      if (label) action.result = { refLabel: label };
    } else {
      action.positionals = [sub, positionals.slice(1).join(' ')];
    }
    return action;
  }

  if (
    command === 'swipe' ||
    command === 'type' ||
    command === 'gesture' ||
    command === 'fold' ||
    command === 'keyboard'
  ) {
    const parsed = parseReplaySeriesFlags(command, args, quoted);
    Object.assign(action.flags, parsed.flags);
    action.positionals = parsed.positionals;
    return action;
  }

  if (command === 'record') {
    const positionals: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
      const token = args[index]!;
      if (token === RETIRED_SCREENSHOT_MAX_SIZE.cliToken) {
        throw new AppError('INVALID_ARGS', RETIRED_SCREENSHOT_MAX_SIZE.migration.record);
      }
      if (token === '--hide-touches') {
        action.flags.hideTouches = true;
        continue;
      }
      if (token === '--fps' && index + 1 < args.length) {
        const parsedFps = Number(args[index + 1]);
        if (Number.isFinite(parsedFps)) {
          action.flags.fps = Math.floor(parsedFps);
        }
        index += 1;
        continue;
      }
      if (token === '--quality' && index + 1 < args.length) {
        const value = args[index + 1]!;
        const exportQuality = recordingQualityInputToExportQuality(value);
        if (exportQuality !== undefined) {
          action.flags.quality = exportQuality;
        }
        index += 1;
        continue;
      }
      positionals.push(token);
    }
    action.positionals = positionals;
    return action;
  }

  if (command === 'screenshot') {
    const positionals: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
      const token = args[index]!;
      const screenshotFlag = readScreenshotScriptFlag({ args, index, flags: action.flags });
      if (screenshotFlag.handled) {
        index = screenshotFlag.nextIndex;
        continue;
      }
      positionals.push(token);
    }
    action.positionals = positionals;
    return action;
  }

  if (command === 'alert') {
    action.positionals = parseReplayAlertLabel(args, action.flags);
    return action;
  }

  if (command === 'find' || command === 'is' || command === 'wait') {
    const parsed =
      command === 'wait'
        ? parseReplayWaitArgs(args, quoted, lineNumber)
        : parseReplayCommandFlags(command, args, quoted);
    const { positionals, flags } = parsed;
    if ('waitTimeoutFromFlag' in parsed && parsed.waitTimeoutFromFlag === true) {
      action.waitTimeoutFromFlag = true;
    }
    action.flags = flags;
    action.positionals = command === 'wait' ? positionals.map(stripWaitRefGeneration) : positionals;
    return action;
  }

  if (command === 'scroll') {
    const parsed = parseReplayCommandFlags(command, args);
    Object.assign(action.flags, parsed.flags);
    action.positionals = parsed.positionals.map(stripRecordedRefGeneration);
    return action;
  }

  // longpress @ref and hover @ref flow through the generic branch:
  // strip recorded generation pins like the branches above.
  action.positionals =
    command === 'longpress' || command === 'hover'
      ? args.map((token) => stripRecordedRefGeneration(token))
      : args;
  return action;
}

function parseReplayWaitArgs(args: string[], quoted: readonly boolean[], lineNumber: number) {
  const nextArgs: string[] = [];
  const nextQuoted: boolean[] = [];
  let timeoutMs: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    const isQuoted = quoted[index] === true;
    if (isQuoted || !token.startsWith('--') || token === '--raw') {
      nextArgs.push(token);
      nextQuoted.push(isQuoted);
      continue;
    }
    const value = readWaitFlagValue(token, args[index + 1], quoted[index + 1] === true, lineNumber);
    index += 1;
    if (token === '--timeout') {
      timeoutMs = value;
    } else {
      nextArgs.push(token, value);
      nextQuoted.push(false, quoted[index] === true);
    }
  }
  const parsed = parseReplayCommandFlags('wait', nextArgs, nextQuoted);
  if (timeoutMs === undefined) return parsed;

  assertWaitTimeoutOperands(parsed.positionals, lineNumber);
  parsed.positionals.push(timeoutMs);
  return { ...parsed, waitTimeoutFromFlag: true as const };
}

function readWaitFlagValue(
  token: string,
  value: string | undefined,
  quoted: boolean,
  lineNumber: number,
): string {
  if (token !== '--timeout' && token !== '--depth' && token !== '--scope') {
    throw new AppError('INVALID_ARGS', `Unknown wait flag ${token} on line ${lineNumber}.`);
  }
  if (value === undefined || (!quoted && value.startsWith('--')) || !value.trim()) {
    throw new AppError('INVALID_ARGS', `wait on line ${lineNumber} requires a value for ${token}.`);
  }
  if (token === '--timeout' && !/^\d+$/.test(value) && !value.includes('${')) {
    throw new AppError('INVALID_ARGS', `wait on line ${lineNumber} requires digits for --timeout.`);
  }
  if (token === '--depth' && parseNonNegativeIntToken(value) === null) {
    throw new AppError(
      'INVALID_ARGS',
      `wait on line ${lineNumber} requires a valid --depth value.`,
    );
  }
  return value;
}

export function assertWaitTimeoutOperands(
  positionals: readonly string[],
  lineNumber: number,
): void {
  const missing = missingWaitOperand(positionals);
  if (missing) {
    throw new AppError(
      'INVALID_ARGS',
      `wait on line ${lineNumber} requires ${missing} when using --timeout.`,
    );
  }
}

function missingWaitOperand([target, second, third]: readonly string[]): string | undefined {
  if (target === undefined) return 'a target';
  if (target === 'stable' && second === undefined) return 'a quiet period';
  if (target === 'text' && second === undefined) return 'a search string';
  if (target === 'absent' && second === undefined) return 'a selector or text';
  if (target === 'absent' && second === 'text' && third === undefined) return 'a search string';
  return undefined;
}

/**
 * A recorded `alert --label <text>` answers the same button on replay. The inline `--label=<text>`
 * spelling is refused, because the script tokenizer splits a quoted inline value at its spaces. A
 * `--label` with no text refuses too: as a positional it would read as the timeout and leave an
 * unlabeled accept, which could press a different button.
 */
function parseReplayAlertLabel(args: string[], flags: SessionAction['flags']): string[] {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--label') {
      index += 1;
    } else if (args[index]?.startsWith('--label=')) {
      throw new AppError(
        'INVALID_ARGS',
        'Write alert --label "<button>" with the text as its own token.',
      );
    }
  }
  const parsed = parseReplayCommandFlags('alert', args);
  if (parsed.positionals.includes('--label') || parsed.flags.label?.trim() === '') {
    throw new AppError('INVALID_ARGS', 'alert --label needs the exact text of an alert button.');
  }
  Object.assign(flags, parsed.flags);
  return parsed.positionals;
}

function hasFillTargetAndText(positionals: string[]): positionals is [string, string, ...string[]] {
  return positionals.length >= 2;
}

function isNumericToken(token: string | undefined): token is string {
  if (!token) return false;
  return !Number.isNaN(Number(token));
}

function tokenizeReplayAction(line: string, lineNumber: number) {
  let command: string | undefined;
  const args: string[] = [];
  const quoted: boolean[] = [];
  let cursor = 0;
  while (cursor < line.length) {
    cursor = skipReplayWhitespace(line, cursor);
    if (cursor >= line.length) break;
    const parsed =
      line[cursor] === '"'
        ? readQuotedReplayToken(line, cursor, { lineNumber, command })
        : (readSingleQuotedReplayToken(line, cursor) ?? readBareReplayToken(line, cursor));
    if (command === undefined) {
      // Only the metadata reader understands quotes inside fields such as device="Pixel QA ".
      if (parsed.value === 'context') break;
      command = parsed.value;
    } else {
      args.push(parsed.value);
      quoted.push(line[cursor] === '"' || line[cursor] === "'");
    }
    cursor = parsed.nextCursor;
  }
  return { command, args, quoted };
}

function skipReplayWhitespace(line: string, cursor: number): number {
  let nextCursor = cursor;
  while (nextCursor < line.length && /\s/.test(line.charAt(nextCursor))) {
    nextCursor += 1;
  }
  return nextCursor;
}

function readQuotedReplayToken(
  line: string,
  cursor: number,
  step: { lineNumber: number; command: string | undefined },
): { value: string; nextCursor: number } {
  const tokenStart = cursor + 1;
  let escaped = false;
  let end = tokenStart;
  for (; end < line.length; end += 1) {
    const char = line.charAt(end);
    if (char === '"' && !escaped) break;
    if (escaped) {
      escaped = false;
      continue;
    }
    escaped = char === '\\';
  }
  if (end >= line.length) {
    throw new AppError('INVALID_ARGS', formatQuotedTokenFailure(step, 'unclosed double quote'));
  }
  // The scan above only locates the closing quote; the literal between the quotes can still
  // carry an invalid escape or a raw control character that JSON.parse refuses.
  const literal = line.slice(cursor, end + 1);
  let value: unknown;
  try {
    value = JSON.parse(literal);
  } catch {
    throw new AppError('INVALID_ARGS', formatQuotedTokenFailure(step, 'invalid quoted value'), {
      hint: 'Quoted replay values are JSON strings: escape backslashes, quotes, tabs, and newlines (\\\\, \\", \\t, \\n).',
    });
  }
  return { value: value as string, nextCursor: end + 1 };
}

/** Names the step, never its source: the line can hold typed text. */
function formatQuotedTokenFailure(
  step: { lineNumber: number; command: string | undefined },
  problem: string,
): string {
  const command = step.command === undefined ? '' : ` (${formatCommandName(step.command)})`;
  return `Invalid replay script line ${step.lineNumber}${command}: ${problem}.`;
}

/**
 * A single-quoted token: `'id="far-button"'` or `'label="Sign in"'` (#3197). The
 * shell's single quotes strip to one argument and keep `"` literal; a hand-written
 * `.ad` line is the same text, so the tokenizer must agree or the identical command
 * parses at the CLI and fails in a script. The guarantee is scoped: a run the shell
 * reads as one quoted argument NOW reads as one argument (`'Sign in'` was two bare
 * tokens before, and taking the shell reading is the point), while a run it would
 * not — an unclosed quote or a quote that stops mid-word (`wait text it's fine`,
 * `'don't do this'`) — keeps its old bare meaning, so no line relied on before this
 * change is re-tokenized. Inside the quotes only `\'` escapes, as in the shell, where
 * a `\` keeps its own character; `\'` itself is the one deliberate extension, because
 * a shell's single quotes carry no apostrophe at all and a selector like
 * `label="don't"` has to be writable in a script without JSON double quotes. The
 * escape only consumes a quote an ODD run of backslashes precedes, so a value ending
 * in literal backslashes still closes; that also makes a value ending in one literal
 * backslash unwritable in single quotes, and double quotes are the spelling for it.
 */
function readSingleQuotedReplayToken(
  line: string,
  cursor: number,
): { value: string; nextCursor: number } | null {
  if (line[cursor] !== "'") return null;
  const end = findSingleQuotedTokenEnd(line, cursor + 1);
  if (end === -1 || !isReplayTokenBoundary(line, end + 1)) return null;
  return {
    value: decodeSingleQuotedReplayLiteral(line.slice(cursor + 1, end)),
    nextCursor: end + 1,
  };
}

/** The closing `'` index, or -1 when the quote never closes at this run. */
function findSingleQuotedTokenEnd(line: string, from: number): number {
  let index = from;
  while (index < line.length) {
    const quote = line.indexOf("'", index);
    if (quote === -1) return -1;
    if (!isBackslashEscaped(line, quote)) return quote;
    index = quote + 1;
  }
  return -1;
}

/** Whether the character at `index` follows an odd run of backslashes: the `\'` escape. */
function isBackslashEscaped(line: string, index: number): boolean {
  let backslashes = 0;
  while (index > 0 && line.charAt(index - 1) === '\\') {
    backslashes += 1;
    index -= 1;
  }
  return backslashes % 2 === 1;
}

function isReplayTokenBoundary(line: string, index: number): boolean {
  return index >= line.length || /\s/.test(line.charAt(index));
}

function decodeSingleQuotedReplayLiteral(value: string): string {
  return value.replaceAll(String.raw`\'`, "'");
}

function readBareReplayToken(line: string, cursor: number): { value: string; nextCursor: number } {
  let end = cursor;
  while (end < line.length && !/\s/.test(line.charAt(end))) {
    end += 1;
  }
  return { value: line.slice(cursor, end), nextCursor: end };
}
