import type { SessionAction } from '@agent-device/contracts/session';
import { GESTURE_FLING_DURATION_MS } from '@agent-device/gestures/gesture-plan';
import { AppError } from '@agent-device/kernel/errors';
import { isSelectorToken, selectorContainsKey, splitFindLocator } from '@agent-device/selectors';
import { formatMaestroPoint } from './export-points.ts';
import { DEFAULT_MAESTRO_COMPATIBILITY_TIMING_POLICY } from './compatibility-policy.ts';
import type {
  ConvertedAction,
  ConvertedWarning,
  MaestroExportCommand,
  MaestroExportConfig,
} from './export-types.ts';
import { NAVIGATION_ACTION_CONVERTERS } from './export-navigation.ts';
import { maestroPatternForLiteralId } from './selector-regex.ts';
import { stringifyMaestroYamlDocuments } from './export-yaml.ts';

export type MaestroExportWarning = {
  line: number;
  action: string;
  message: string;
};

export type MaestroExportResult = {
  yaml: string;
  warnings: MaestroExportWarning[];
};

export type MaestroSelectorProjection = string | Readonly<Record<string, string | boolean>> | null;

export type MaestroExportOptions = {
  actionLines?: number[];
  metadata?: { env?: Record<string, string> };
  resolveSelector(expression: string): MaestroSelectorProjection;
};

type ExportContext = {
  config: MaestroExportConfig;
  warnings: MaestroExportWarning[];
  unsupported: MaestroExportWarning[];
};

type ActionConverter = (
  action: SessionAction,
  resolveSelector: MaestroExportOptions['resolveSelector'],
) => ConvertedAction;
type SwipeGeometry = {
  start: string;
  end: string;
  duration: number;
};

const LONG_PRESS_DURATION_WARNING =
  'long-press duration exports as Maestro longPressOn; Maestro uses its default long-press duration';
const LABEL_SELECTOR_EXPORT_WARNING =
  'label= selectors export as Maestro text; Maestro text matching is broader than agent-device label-only matching';

export function exportReplayActionsToMaestro(
  actions: SessionAction[],
  options: MaestroExportOptions,
): MaestroExportResult {
  const context: ExportContext = {
    config: buildInitialConfig(options.metadata),
    warnings: [],
    unsupported: [],
  };
  const commands: MaestroExportCommand[] = [];

  const resolveSelector = (expression: string) => {
    const selector = options.resolveSelector(expression);
    if (!selector || typeof selector === 'string' || typeof selector.id !== 'string')
      return selector;
    const id = maestroPatternForLiteralId(selector.id);
    return id === null ? null : { ...selector, id };
  };

  for (const [index, action] of actions.entries()) {
    const line = options.actionLines?.[index] ?? index + 1;
    const converted = convertAction(action, resolveSelector);
    switch (converted.kind) {
      case 'commands':
        commands.push(...converted.commands);
        appendWarnings(context, converted.warnings, action, line);
        break;
      case 'config':
        context.config.appId ??= converted.appId;
        commands.push(...converted.commands);
        appendWarnings(context, converted.warnings, action, line);
        break;
      case 'unsupported':
        context.unsupported.push({
          line,
          action: formatActionForMessage(action),
          message: converted.message,
        });
        break;
    }
  }

  if (context.unsupported.length > 0) {
    throw new AppError(
      'INVALID_ARGS',
      `Cannot export replay to Maestro YAML: unsupported .ad action ${formatUnsupportedList(
        context.unsupported,
      )}.`,
      { unsupported: context.unsupported },
    );
  }

  return {
    yaml: formatMaestroYaml(context.config, commands),
    warnings: context.warnings,
  };
}

function buildInitialConfig(metadata: MaestroExportOptions['metadata']): MaestroExportConfig {
  return metadata?.env && Object.keys(metadata.env).length > 0 ? { env: metadata.env } : {};
}

const ACTION_CONVERTERS: Record<string, ActionConverter> = {
  ...NAVIGATION_ACTION_CONVERTERS,
  click: convertClickAction,
  press: convertClickAction,
  longpress: convertLongPressAction,
  fill: convertFillAction,
  type: convertTypeAction,
  wait: convertWaitAction,
  find: convertFindAction,
  screenshot: convertScreenshotAction,
  scroll: convertScrollAction,
  swipe: convertSwipeAction,
};

function convertAction(
  action: SessionAction,
  resolveSelector: MaestroExportOptions['resolveSelector'],
): ConvertedAction {
  return (
    ACTION_CONVERTERS[action.command]?.(action, resolveSelector) ?? {
      kind: 'unsupported',
      message: `${action.command} has no Maestro equivalent`,
    }
  );
}

function convertClickAction(
  action: SessionAction,
  resolveSelector: MaestroExportOptions['resolveSelector'],
): ConvertedAction {
  const [first, second] = action.positionals;
  if (!first) return { kind: 'unsupported', message: `${action.command} requires a target` };
  const tapTarget = readTapTarget(first, second, resolveSelector);
  if (!tapTarget) return { kind: 'unsupported', message: 'tap target is not Maestro-compatible' };

  const tapOptions = readRepeatedTapOptions(action);
  if (!tapOptions.ok) return { kind: 'unsupported', message: tapOptions.message };

  if (action.flags.doubleTap === true) {
    return {
      kind: 'commands',
      commands: [{ doubleTapOn: tapTarget }],
      warnings: [
        ...readLabelSelectorWarnings(first),
        ...readIgnoredRepeatedTapOptionWarnings(action, 'doubleTapOn'),
      ],
    };
  }
  if (typeof action.flags.holdMs === 'number') {
    return {
      kind: 'commands',
      commands: [{ longPressOn: tapTarget }],
      warnings: [
        ...readLabelSelectorWarnings(first),
        formatLongPressDurationWarning(action.flags.holdMs),
        ...readIgnoredRepeatedTapOptionWarnings(action, 'longPressOn'),
      ],
    };
  }

  return {
    kind: 'commands',
    commands: [withTapOptions(tapTarget, tapOptions.options)],
    warnings: readLabelSelectorWarnings(first),
  };
}

function convertLongPressAction(
  action: SessionAction,
  resolveSelector: MaestroExportOptions['resolveSelector'],
): ConvertedAction {
  const [first, second, third] = action.positionals;
  if (!first) return { kind: 'unsupported', message: 'longpress requires a target' };
  if (isNumber(first) && isNumber(second)) {
    return {
      kind: 'commands',
      commands: [{ longPressOn: { point: formatMaestroPoint(first, second) } }],
      warnings: isNumber(third) ? [formatLongPressDurationWarning(Number(third))] : [],
    };
  }
  if (first.startsWith('@')) {
    return { kind: 'unsupported', message: 'longpress target is not Maestro-compatible' };
  }
  const last = action.positionals.at(-1);
  const durationMs = action.positionals.length > 1 && isNumber(last) ? Number(last) : null;
  const targetTokens = durationMs === null ? action.positionals : action.positionals.slice(0, -1);
  const expression = targetTokens.join(' ').trim();
  if (!expression) return { kind: 'unsupported', message: 'longpress requires a target' };
  const target = resolveSelector(expression);
  if (!target) {
    return { kind: 'unsupported', message: 'longpress target is not Maestro-compatible' };
  }
  return {
    kind: 'commands',
    commands: [{ longPressOn: target }],
    warnings: [
      ...readLabelSelectorWarnings(expression),
      ...(durationMs === null ? [] : [formatLongPressDurationWarning(durationMs)]),
    ],
  };
}

function formatLongPressDurationWarning(durationMs: number): string {
  return `${LONG_PRESS_DURATION_WARNING} instead of ${durationMs}ms`;
}

function readIgnoredRepeatedTapOptionWarnings(
  action: SessionAction,
  maestroCommand: 'doubleTapOn' | 'longPressOn',
): string[] {
  const warnings: string[] = [];
  if (typeof action.flags.count === 'number' && action.flags.count > 1) {
    warnings.push(
      `tap --count ${action.flags.count} is not represented by Maestro ${maestroCommand}`,
    );
  }
  if (typeof action.flags.intervalMs === 'number' && action.flags.intervalMs > 0) {
    warnings.push(
      `tap --interval-ms ${action.flags.intervalMs} is not represented by Maestro ${maestroCommand}`,
    );
  }
  return warnings;
}

function readIgnoredTypingDelayWarnings(action: SessionAction): ConvertedWarning[] {
  const { delayMs } = action.flags;
  if (delayMs === undefined || delayMs <= 0) return [];
  // Keep typed text out of the delay diagnostic.
  const option = `${action.command} --delay-ms ${delayMs}`;
  return [{ action: option, message: `Maestro export cannot preserve ${option}` }];
}

function convertFillAction(
  action: SessionAction,
  resolveSelector: MaestroExportOptions['resolveSelector'],
): ConvertedAction {
  const {
    target: [target, y],
    text,
  } = splitFillPositionals(action.positionals);
  if (!target || text === undefined) {
    return { kind: 'unsupported', message: 'fill requires a target and text' };
  }
  const tapTarget = readTapTarget(target, y, resolveSelector);
  if (!tapTarget) return { kind: 'unsupported', message: 'fill target is not Maestro-compatible' };
  if (text.length === 0) {
    // The clear request (#2063): `inputText: ""` types nothing in Maestro, so the recorded
    // clear would silently become a no-op. `eraseText` is Maestro's clear verb; without a
    // count it erases up to its 50-character default, which is a bound this export cannot
    // recover the real length for.
    return {
      kind: 'commands',
      commands: [{ tapOn: tapTarget }, 'eraseText'],
      warnings: [
        ...readLabelSelectorWarnings(target),
        'fill "" exports as tapOn + eraseText; Maestro erases at most its 50-character default',
      ],
    };
  }
  return {
    kind: 'commands',
    commands: [{ tapOn: tapTarget }, { inputText: text }],
    warnings: [
      ...readLabelSelectorWarnings(target),
      'fill exports as tapOn + inputText; Maestro may append text instead of replacing existing field contents',
      ...readIgnoredTypingDelayWarnings(action),
    ],
  };
}

function splitFillPositionals(positionals: string[]): { target: string[]; text?: string } {
  const targetLength = isNumber(positionals[0]) && isNumber(positionals[1]) ? 2 : 1;
  return { target: positionals.slice(0, targetLength), text: positionals[targetLength] };
}

function convertTypeAction(action: SessionAction): ConvertedAction {
  if (action.positionals.length === 0) {
    return { kind: 'unsupported', message: 'type requires text' };
  }
  const text = action.positionals.join(' ');
  const eraseCount = readBackspaceCount(text);
  return {
    kind: 'commands',
    commands: [eraseCount !== null ? { eraseText: eraseCount } : { inputText: text }],
    warnings: readIgnoredTypingDelayWarnings(action),
  };
}

// The `wait` keyword forms follow `@agent-device/command-registry/wait-positionals`. That module
// stays off this package's eager closure, so the keywords that are not selectors are named here.
function convertWaitAction(
  action: SessionAction,
  resolveSelector: MaestroExportOptions['resolveSelector'],
): ConvertedAction {
  const converted = convertWaitTarget(action, resolveSelector);
  const scope = action.flags.snapshotScope;
  if (converted.kind !== 'commands' || scope === undefined) return converted;
  return {
    ...converted,
    warnings: [
      ...(converted.warnings ?? []),
      `wait --scope ${scope} is not represented by Maestro wait`,
    ],
  };
}

function convertWaitTarget(
  action: SessionAction,
  resolveSelector: MaestroExportOptions['resolveSelector'],
): ConvertedAction {
  const [first] = action.positionals;
  if (!first) return { kind: 'unsupported', message: 'wait requires a target or duration' };
  if (first.startsWith('@')) {
    return {
      kind: 'unsupported',
      message: 'wait @ref names a session-local ref; record a selector wait to export it',
    };
  }
  if (isNumber(first)) {
    return {
      kind: 'commands',
      commands: [{ waitForAnimationToEnd: { timeout: Number(first) } }],
      warnings: [
        'wait <ms> exports as waitForAnimationToEnd and may return before the full duration',
      ],
    };
  }
  if (first === 'stable') return convertStableWait(action.positionals.slice(1));
  if (first === 'absent') {
    return {
      kind: 'unsupported',
      message: 'strict wait absent requires zero selector matches and is unsupported by Maestro',
    };
  }
  const operands = first === 'text' ? action.positionals.slice(1) : action.positionals;
  const last = operands.at(-1);
  const timeoutMs = operands.length > 1 && isNumber(last) ? Number(last) : null;
  const target = timeoutMs === null ? operands : operands.slice(0, -1);
  if (first === 'text') {
    const text = target.join(' ').trim();
    if (!text) return { kind: 'unsupported', message: 'wait text requires the text to wait for' };
    return extendedWaitUntilVisible(text, timeoutMs);
  }
  const expression = target.join(' ').trim();
  const selector = resolveSelector(expression);
  if (!selector) return { kind: 'unsupported', message: 'wait selector is not Maestro-compatible' };
  return {
    ...extendedWaitUntilVisible(selector, timeoutMs),
    warnings: readLabelSelectorWarnings(expression),
  };
}

/** `wait stable [quietMs] [timeoutMs]`: anything else is a malformed recording, not a default. */
function convertStableWait(args: readonly string[]): ConvertedAction {
  if (args.length > 2 || !args.every((arg) => isNumber(arg))) {
    return {
      kind: 'unsupported',
      message: 'wait stable takes at most a numeric quietMs and timeoutMs',
    };
  }
  const timeout = args[1];
  return {
    kind: 'commands',
    commands: [
      timeout === undefined
        ? 'waitForAnimationToEnd'
        : { waitForAnimationToEnd: { timeout: Number(timeout) } },
    ],
    warnings: [
      'wait stable exports as waitForAnimationToEnd, which uses its own screen-stability threshold instead of the quiet window',
    ],
  };
}

function extendedWaitUntilVisible(
  visible: NonNullable<MaestroSelectorProjection>,
  timeoutMs: number | null,
): Extract<ConvertedAction, { kind: 'commands' }> {
  return {
    kind: 'commands',
    commands: [
      {
        extendedWaitUntil: {
          visible,
          timeout:
            timeoutMs ?? DEFAULT_MAESTRO_COMPATIBILITY_TIMING_POLICY.extendedWaitUntilTimeoutMs,
        },
      },
    ],
  };
}

function readLabelSelectorWarnings(expression: string): string[] {
  return selectorContainsKey(expression, 'label') ? [LABEL_SELECTOR_EXPORT_WARNING] : [];
}

function convertFindAction(action: SessionAction): ConvertedAction {
  const [kind, query, assertion] = action.positionals;
  if (kind !== 'text' || !query || !assertion) {
    return {
      kind: 'unsupported',
      message: 'only find text <query> exists|missing exports to Maestro',
    };
  }
  if (assertion === 'exists') return { kind: 'commands', commands: [{ assertVisible: query }] };
  if (assertion === 'missing' || assertion === 'not-exists') {
    return { kind: 'commands', commands: [{ assertNotVisible: query }] };
  }
  return { kind: 'unsupported', message: `find text assertion "${assertion}" is unsupported` };
}

function convertScreenshotAction(
  action: SessionAction,
  resolveSelector: MaestroExportOptions['resolveSelector'],
): ConvertedAction {
  const [name] = action.positionals;
  if (!name) return { kind: 'unsupported', message: 'screenshot requires an output path' };
  const cropOn = action.flags.screenshotCropOn;
  if (cropOn === undefined) return { kind: 'commands', commands: [{ takeScreenshot: name }] };
  const target = readTapTarget(cropOn, undefined, resolveSelector);
  if (!target) {
    return {
      kind: 'unsupported',
      message: 'screenshot --crop-on target is not Maestro-compatible',
    };
  }
  return {
    kind: 'commands',
    commands: [{ takeScreenshot: { path: name, cropOn: target } }],
    warnings: readLabelSelectorWarnings(cropOn),
  };
}

function convertScrollAction(action: SessionAction): ConvertedAction {
  const [direction, amount] = action.positionals;
  if (direction && direction !== 'down') {
    return { kind: 'unsupported', message: `scroll ${direction} is not exported yet` };
  }
  const { pixels, until, maxPasses } = action.flags;
  const omitted: string[] = [];
  if (amount !== undefined) omitted.push(`amount ${amount}`);
  if (pixels !== undefined) omitted.push(`--pixels ${pixels}`);
  if (until !== undefined) {
    const limit = maxPasses === undefined ? '' : ` --max-passes ${maxPasses}`;
    omitted.push(`--until ${until}${limit}`);
  }
  return {
    kind: 'commands',
    commands: ['scroll'],
    warnings: omitted.map((option) => `scroll ${option} is not represented by Maestro scroll`),
  };
}

function convertSwipeAction(action: SessionAction): ConvertedAction {
  const swipe = readSwipeGeometry(action);
  if (!swipe) return { kind: 'unsupported', message: 'only coordinate swipe exports to Maestro' };
  const count = readSwipeCount(action);
  if (count === null)
    return { kind: 'unsupported', message: 'swipe count must be a positive integer' };
  const unsupportedFlag = readUnsupportedSwipeFlag(action);
  if (unsupportedFlag) return { kind: 'unsupported', message: unsupportedFlag };
  return {
    kind: 'commands',
    commands: Array.from({ length: count }, () => ({ swipe })),
  };
}

/**
 * `swipe` carries no duration positional, so the export states the canonical
 * fling duration rather than letting Maestro apply its own 400 ms default to a
 * gesture the script runs at 100 ms.
 */
function readSwipeGeometry(action: SessionAction): SwipeGeometry | undefined {
  const [x1, y1, x2, y2] = action.positionals;
  if (!isNumber(x1) || !isNumber(y1) || !isNumber(x2) || !isNumber(y2)) return undefined;
  return {
    start: formatMaestroPoint(x1, y1),
    end: formatMaestroPoint(x2, y2),
    duration: GESTURE_FLING_DURATION_MS,
  };
}

function readSwipeCount(action: SessionAction): number | null {
  const count = action.flags.count ?? 1;
  return Number.isInteger(count) && count >= 1 ? count : null;
}

function readUnsupportedSwipeFlag(action: SessionAction): string | undefined {
  if (action.flags.pauseMs !== undefined) return 'swipe --pause-ms has no Maestro equivalent';
  if (action.flags.pattern && action.flags.pattern !== 'one-way') {
    return 'swipe ping-pong pattern has no Maestro equivalent';
  }
  return undefined;
}

function readTapTarget(
  first: string,
  second: string | undefined,
  resolveSelector: MaestroExportOptions['resolveSelector'],
): unknown | null {
  if (isNumber(first) && isNumber(second)) return { point: formatMaestroPoint(first, second) };
  if (first.startsWith('@')) return null;
  return resolveSelector(first);
}

function readRepeatedTapOptions(
  action: SessionAction,
): { ok: true; options: Record<string, unknown> } | { ok: false; message: string } {
  const unsupported = readUnsupportedRepeatedTapOption(action);
  if (unsupported) return { ok: false, message: unsupported };
  return { ok: true, options: buildRepeatedTapOptions(action) };
}

function buildRepeatedTapOptions(action: SessionAction): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  if (typeof action.flags.count === 'number' && action.flags.count > 1) {
    options.repeat = action.flags.count;
  }
  if (typeof action.flags.intervalMs === 'number' && action.flags.intervalMs > 0) {
    options.delay = action.flags.intervalMs;
  }
  return options;
}

function readUnsupportedRepeatedTapOption(action: SessionAction): string | undefined {
  if (action.flags.jitterPx !== undefined) {
    return 'tap --jitter-px has no Maestro equivalent';
  }
  if (action.flags.clickButton && action.flags.clickButton !== 'primary') {
    return `tap --button ${action.flags.clickButton} has no Maestro equivalent`;
  }
  return undefined;
}

function withTapOptions(target: unknown, options: Record<string, unknown>): MaestroExportCommand {
  if (Object.keys(options).length === 0) return { tapOn: target };
  if (typeof target === 'string') return { tapOn: { text: target, ...options } };
  if (target && typeof target === 'object' && !Array.isArray(target)) {
    return { tapOn: { ...(target as Record<string, unknown>), ...options } };
  }
  return { tapOn: target };
}

function readBackspaceCount(text: string): number | null {
  if (text.length === 0) return null;
  if (![...text].every((char) => char === '\b')) return null;
  return text.length;
}

function appendWarnings(
  context: ExportContext,
  warnings: ConvertedWarning[] | undefined,
  action: SessionAction,
  line: number,
): void {
  for (const warning of warnings ?? []) {
    context.warnings.push(
      typeof warning === 'string'
        ? { line, action: formatActionForMessage(action), message: warning }
        : { line, ...warning },
    );
  }
}

function formatMaestroYaml(config: MaestroExportConfig, commands: MaestroExportCommand[]): string {
  const hasConfig = Object.keys(config).length > 0;
  const docs: unknown[] = hasConfig ? [config, commands] : [commands];
  return stringifyMaestroYamlDocuments(docs);
}

function formatUnsupportedList(entries: MaestroExportWarning[]): string {
  return entries
    .map((entry) => `line ${entry.line} (${entry.action}): ${entry.message}`)
    .join('; ');
}

function formatActionForMessage(action: SessionAction): string {
  return [action.command, ...readPositionalsWithoutTypedText(action)].join(' ').trim();
}

/** Typed text can be a password or a one-time code, so no export diagnostic may contain it. */
function readPositionalsWithoutTypedText({ command, positionals }: SessionAction): string[] {
  if (command === 'type') return [];
  if (command === 'fill') {
    const { target, text } = splitFillPositionals(positionals);
    const [first = ''] = target;
    // A lone value that is no target is the text of a fill whose target is missing.
    const isTarget =
      text !== undefined || target.length === 2 || first.startsWith('@') || isSelectorToken(first);
    return isTarget ? target : [];
  }
  if (command === 'find') {
    const actionIndex = splitFindLocator(positionals).queryIndex + 1;
    const findAction = positionals[actionIndex]?.toLowerCase();
    if (findAction === 'fill' || findAction === 'type')
      return positionals.slice(0, actionIndex + 1);
  }
  return positionals;
}

function isNumber(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== '' && Number.isFinite(Number(value));
}
