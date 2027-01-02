import { MAX_ARMABLE_WAIT_WINDOW_MS, parseTimeout } from './timeout-policy.ts';
import {
  detectUnknownSelectorKeyToken,
  isRoleHintWord,
  isSelectorToken,
  isValidSelectorExpression,
  SELECTOR_KEY_NAMES,
  splitSelectorFromArgs,
} from '@agent-device/selectors';

export type WaitInvalidReason =
  | 'wait-budget-too-long'
  | 'unknown-selector-key'
  | 'selector-shaped-text'
  | 'absent-selector-required'
  | 'invalid-sleep-arguments'
  | 'invalid-ref-arguments'
  | 'invalid-stable-arguments';

export type WaitParsed =
  | { kind: 'sleep'; durationMs: number }
  | { kind: 'ref'; rawRef: string; timeoutMs: number | null }
  | { kind: 'selector'; selectorExpression: string; timeoutMs: number | null }
  | { kind: 'absent'; selectorExpression: string; timeoutMs: number | null }
  | { kind: 'absent-text'; text: string; timeoutMs: number | null }
  | { kind: 'text'; text: string; timeoutMs: number | null }
  | { kind: 'stable'; quietMs: number | null; timeoutMs: number | null }
  | { kind: 'invalid'; reason: WaitInvalidReason; message: string };

// Words that name a wait CONDITION rather than a selector key. A caller leading with one of these
// almost certainly wants the selector form — `visible`/`hidden` are already selector keys, so they
// never reach this list; they parse as valid boolean-key selector terms instead (#1800).
const CONDITION_WORDS = new Set(['exists', 'present', 'appears', 'gone', 'disappears']);

export function parseWaitPositionals(args: string[]): WaitParsed | null {
  const target = parseWaitTarget(args);
  return waitBudgetRefusal(waitBudgetMs(target)) ?? target;
}

export function waitBudgetRefusal(
  budgetMs: number | null | undefined,
): Extract<WaitParsed, { kind: 'invalid' }> | undefined {
  if (typeof budgetMs !== 'number' || budgetMs <= MAX_ARMABLE_WAIT_WINDOW_MS) return undefined;
  return {
    kind: 'invalid',
    reason: 'wait-budget-too-long',
    message: `Wait durations and timeouts cannot exceed ${MAX_ARMABLE_WAIT_WINDOW_MS} ms.`,
  };
}

function parseWaitTarget(args: string[]): WaitParsed | null {
  const firstArg = args[0];
  if (firstArg === undefined) return null;
  const sleepMs = parseTimeout(firstArg);
  if (sleepMs !== null) return parseSleep(args, sleepMs);
  if (firstArg === 'text') return parseTextKeyword(args);
  if (firstArg === 'stable') return parseStableKeyword(args);
  if (firstArg.startsWith('@')) return parseRefWait(firstArg, args.slice(1));
  const timeoutMs = parseTimeout(args.at(-1));
  if (firstArg === 'absent') return parseAbsentKeyword(args, timeoutMs);
  return parseSelectorOrText(args, timeoutMs);
}

function parseSleep(args: string[], durationMs: number): WaitParsed {
  if (args.length !== 1 || !args[0]?.trim() || durationMs < 0) {
    return {
      kind: 'invalid',
      reason: 'invalid-sleep-arguments',
      message:
        'Use wait <ms> with one nonnegative duration in milliseconds. To wait for numeric text, use wait text 0042 [timeoutMs].',
    };
  }
  return { kind: 'sleep', durationMs };
}

function parseRefWait(rawRef: string, args: string[]): WaitParsed {
  if (args.length === 0) return { kind: 'ref', rawRef, timeoutMs: null };
  const timeoutMs = parseTimeout(args[0]?.trim());
  if (args.length !== 1 || timeoutMs === null || timeoutMs < 0) {
    return {
      kind: 'invalid',
      reason: 'invalid-ref-arguments',
      message:
        'Use wait @ref [timeoutMs] with at most one nonnegative timeout in milliseconds, for example wait @e12 2000.',
    };
  }
  return { kind: 'ref', rawRef, timeoutMs };
}

function parseTextKeyword(args: string[]): WaitParsed {
  const timeoutMs = args.length > 2 ? parseTimeout(args.at(-1)) : null;
  const text = timeoutMs !== null ? args.slice(1, -1).join(' ') : args.slice(1).join(' ');
  return { kind: 'text', text: text.trim(), timeoutMs };
}

function parseStableKeyword(args: string[]): WaitParsed {
  const durations = args.slice(1).map((arg) => parseTimeout(arg.trim()));
  if (durations.length > 2 || durations.some((duration) => duration === null || duration < 0)) {
    return {
      kind: 'invalid',
      reason: 'invalid-stable-arguments',
      message:
        'Use wait stable [quietMs] [timeoutMs] with up to two nonnegative numeric durations in milliseconds, for example wait stable 500 2000.',
    };
  }
  const [quietMs = null, timeoutMs = null] = durations;
  return { kind: 'stable', quietMs, timeoutMs };
}

function parseAbsentKeyword(args: string[], timeoutMs: number | null): WaitParsed {
  if (args[1] === 'text') {
    const textTimeout = args.length > 3 ? parseTimeout(args.at(-1)) : null;
    const text = (textTimeout !== null ? args.slice(2, -1) : args.slice(2)).join(' ').trim();
    if (text.length > 0) return { kind: 'absent-text', text, timeoutMs: textTimeout };
    return {
      kind: 'invalid',
      reason: 'absent-selector-required',
      message: formatAbsentSelectorMessage(args.slice(1)),
    };
  }
  const selectorArgs = timeoutMs !== null ? args.slice(1, -1) : args.slice(1);
  const split = splitSelectorFromArgs(selectorArgs);
  if (
    selectorArgs.length > 0 &&
    split?.rest.length === 0 &&
    isValidSelectorExpression(split.selectorExpression)
  ) {
    return {
      kind: 'absent',
      selectorExpression: split.selectorExpression,
      timeoutMs,
    };
  }
  return {
    kind: 'invalid',
    reason: 'absent-selector-required',
    message: formatAbsentSelectorMessage(selectorArgs),
  };
}

function formatAbsentSelectorMessage(selectorArgs: string[]): string {
  const raw = selectorArgs.join(' ');
  if (/^text(?:\s|$)/.test(raw)) {
    return `wait absent requires a selector or text. Use wait absent text "<text>" [timeoutMs] for a substring, or wait absent 'text="Refreshing content"' for an exact selector.`;
  }
  return raw.length > 0
    ? `wait absent requires one valid selector; received "${raw}". Use wait absent '<selector>' [timeoutMs] or wait absent text "<text>" [timeoutMs].`
    : 'wait absent requires <selector> [timeoutMs] or text <text> [timeoutMs].';
}

/**
 * The fallback path once `wait` isn't a keyword form, a sleep, or a `@ref`: either a full selector
 * expression, or literal text. #1800: a token shaped like a selector (a recognized key, or an
 * unrecognized `key=value`) must never silently degrade to literal text just because the overall
 * positional list failed to parse as a full selector expression — that is exactly the shape that
 * reads as an absent element after a full timeout instead of the caller's own mistake.
 */
function parseSelectorOrText(args: string[], timeoutMs: number | null): WaitParsed {
  const argsWithoutTimeout = timeoutMs !== null ? args.slice(0, -1) : args.slice();
  const split = splitSelectorFromArgs(argsWithoutTimeout);
  if (split && split.rest.length === 0 && isValidSelectorExpression(split.selectorExpression)) {
    return { kind: 'selector', selectorExpression: split.selectorExpression, timeoutMs };
  }
  const rejection = detectSelectorShapedRejection(argsWithoutTimeout, split);
  if (rejection) return rejection;
  const text = timeoutMs !== null ? args.slice(0, -1).join(' ') : args.join(' ');
  return { kind: 'text', text: text.trim(), timeoutMs };
}

function detectSelectorShapedRejection(
  argsWithoutTimeout: string[],
  split: { selectorExpression: string; rest: string[] } | null,
): Extract<WaitParsed, { kind: 'invalid' }> | null {
  for (const token of argsWithoutTimeout) {
    const unknownKey = detectUnknownSelectorKeyToken(token);
    if (unknownKey) {
      return {
        kind: 'invalid',
        reason: 'unknown-selector-key',
        message: formatUnknownSelectorKeyMessage(unknownKey, argsWithoutTimeout),
      };
    }
  }
  if (split && split.rest.length > 0) {
    return {
      kind: 'invalid',
      reason: 'selector-shaped-text',
      message: formatTrailingArgsMessage(split, argsWithoutTimeout),
    };
  }
  if (argsWithoutTimeout.some((token) => isSelectorToken(token))) {
    return {
      kind: 'invalid',
      reason: 'selector-shaped-text',
      message: formatSelectorShapedMessage(argsWithoutTimeout),
    };
  }
  return null;
}

function formatUnknownSelectorKeyMessage(
  unknownKey: { key: string; value: string },
  argsWithoutTimeout: string[],
): string {
  const raw = argsWithoutTimeout.join(' ');
  const hintValue = isRoleHintWord(unknownKey.key)
    ? `role=${unknownKey.key} label="${unknownKey.value}"`
    : `label="${unknownKey.value}"`;
  return (
    `Unknown selector key "${unknownKey.key}" in "${raw}". Supported: ${SELECTOR_KEY_NAMES.join(', ')}. ` +
    `Use wait '${hintValue}' [timeoutMs] to wait for the selector, or wait text '${raw}' [timeoutMs] to wait for the literal text "${raw}".`
  );
}

function formatTrailingArgsMessage(
  split: { selectorExpression: string; rest: string[] },
  argsWithoutTimeout: string[],
): string {
  const raw = argsWithoutTimeout.join(' ');
  return (
    `Selector ${split.selectorExpression} is followed by unexpected extra arguments: "${split.rest.join(' ')}". ` +
    `Selector values with spaces need quotes, e.g. label="Sign in". ` +
    `Use wait '<selector>' [timeoutMs], or wait text '${raw}' [timeoutMs] to wait for the literal text "${raw}".`
  );
}

function formatSelectorShapedMessage(argsWithoutTimeout: string[]): string {
  const raw = argsWithoutTimeout.join(' ');
  const plainTokens = argsWithoutTimeout.filter((token) => !isSelectorToken(token));
  const selectorTokens = argsWithoutTimeout.filter((token) => isSelectorToken(token));
  if (plainTokens.length > 0) {
    const offending = plainTokens[0]!;
    const conditionHint = CONDITION_WORDS.has(offending.toLowerCase())
      ? ` "${offending}" describes a condition, not a selector key. Use the selector form: ` +
        (offending.toLowerCase() === 'gone' || offending.toLowerCase() === 'disappears'
          ? `wait absent '${selectorTokens.join(' ')}' [timeoutMs] to wait for zero matches.`
          : `wait '${selectorTokens.join(' ')}' [timeoutMs] to wait for it to appear.`)
      : ` "${offending}" is not a recognized selector key (${SELECTOR_KEY_NAMES.join(', ')}).`;
    return (
      `"${raw}" mixes plain word "${offending}" with selector-shaped "${selectorTokens.join(' ')}", ` +
      `so it is neither a valid selector nor safe as literal text.${conditionHint} ` +
      `Use wait '<selector>' [timeoutMs] for a selector, or wait text '${raw}' [timeoutMs] to wait for the literal text "${raw}".`
    );
  }
  return (
    `"${raw}" looks like a selector key but is not a valid selector expression. ` +
    `Use wait '<selector>' [timeoutMs], e.g. wait '${argsWithoutTimeout[0]}="value"' [timeoutMs], ` +
    `or wait text '${raw}' [timeoutMs] to wait for the literal text "${raw}".`
  );
}

/**
 * The user-supplied budget of a `wait` invocation, or null when none was given.
 * The budget travels as a positional, not a flag, so it is parsed the same way
 * the daemon will. Referenced by the `wait` descriptor's timeout policy
 * (ADR 0008) so the client's request envelope can extend past it.
 */
export function resolveWaitBudgetMs(positionals: string[]): number | null {
  return waitBudgetMs(parseWaitPositionals(positionals));
}

function waitBudgetMs(parsed: WaitParsed | null): number | null {
  if (!parsed || parsed.kind === 'invalid') return null;
  return parsed.kind === 'sleep' ? parsed.durationMs : parsed.timeoutMs;
}
