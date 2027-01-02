import { AppError } from '@agent-device/kernel/errors';
import type { SessionAction } from '@agent-device/contracts/session';
// The ${VAR} scope/env/resolution semantics are `.ad` script-language
// semantics, same as `env KEY=VALUE` directive parsing (#1478 P5 review,
// "genuinely shared recording vocabulary" relocated to its owner) — the key
// shape comes from the sibling script grammar module.
import { assertWaitTimeoutOperands, REPLAY_VAR_KEY_RE } from './script.ts';
import type { ReplayFormat } from './format.ts';

export type ReplayVarScope = {
  values: Readonly<Record<string, string>>;
  /** Built-ins resolved into an action, tracked for divergence redaction. */
  expandedBuiltinNames?: Set<string>;
};

import type { ReplayVarSources } from '@agent-device/contracts/replay-script-data';

const SHELL_PREFIX = 'AD_VAR_';

/**
 * The variable names each replay format accepts from `-e KEY=VALUE` and `AD_VAR_<KEY>`: the
 * names its `${...}` lookup can read. Maestro flows look up mixed-case and dotted names.
 */
const REPLAY_VAR_KEY_GRAMMAR: Record<ReplayFormat, { pattern: RegExp; description: string }> = {
  ad: { pattern: REPLAY_VAR_KEY_RE, description: 'uppercase letters, digits, and underscores' },
  maestro: {
    // `__proto__` cannot be an own key of the plain-object scopes these values merge into.
    pattern: /^(?!__proto__$)[A-Za-z_][A-Za-z0-9_.]*$/,
    description:
      'letters, digits, underscores, and dots, starting with a letter or underscore (not __proto__)',
  },
};
const RESERVED_NAMESPACE_PREFIX = 'AD_';

function isReservedNamespaceKey(key: string): boolean {
  return key.startsWith(RESERVED_NAMESPACE_PREFIX);
}

function reservedNamespaceError(key: string): AppError {
  return new AppError(
    'INVALID_ARGS',
    `The AD_* namespace is reserved for built-in variables. Rename ${key} to avoid the AD_ prefix.`,
  );
}

export function buildReplayVarScope(sources: ReplayVarSources): ReplayVarScope {
  const merged: Record<string, string> = {};
  // builtins are trusted (set by the runtime) and may legitimately use AD_*.
  if (sources.builtins) {
    for (const [key, value] of Object.entries(sources.builtins)) {
      merged[key] = value;
    }
  }
  const untrustedLayers: Array<Record<string, string> | undefined> = [
    sources.fileEnv,
    sources.shellEnv,
    sources.cliEnv,
  ];
  for (const layer of untrustedLayers) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      if (isReservedNamespaceKey(key)) {
        throw reservedNamespaceError(key);
      }
      merged[key] = value;
    }
  }
  return { values: merged, expandedBuiltinNames: new Set() };
}

export function collectReplayShellEnv(
  processEnv: NodeJS.ProcessEnv,
  format: ReplayFormat,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(processEnv)) {
    if (typeof value !== 'string') continue;
    if (!rawKey.startsWith(SHELL_PREFIX)) continue;
    const key = rawKey.slice(SHELL_PREFIX.length);
    if (key.length === 0) continue;
    if (!REPLAY_VAR_KEY_GRAMMAR[format].pattern.test(key)) continue;
    // Belt-and-suspenders: never let the stripped key land back in the reserved
    // AD_* namespace (e.g. shell `AD_VAR_AD_SESSION=evil` would become `AD_SESSION`).
    if (isReservedNamespaceKey(key)) continue;
    result[key] = value;
  }
  return result;
}

export function parseReplayCliEnvEntries(
  entries: readonly string[],
  format: ReplayFormat,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of entries) {
    const eqIndex = entry.indexOf('=');
    if (eqIndex <= 0) {
      throw new AppError('INVALID_ARGS', `Invalid -e entry "${entry}": expected KEY=VALUE.`);
    }
    const key = entry.slice(0, eqIndex);
    const grammar = REPLAY_VAR_KEY_GRAMMAR[format];
    if (!grammar.pattern.test(key)) {
      throw new AppError(
        'INVALID_ARGS',
        `Invalid -e key "${key}": keys must be ${grammar.description} (e.g. APP_ID).`,
      );
    }
    if (isReservedNamespaceKey(key)) {
      throw reservedNamespaceError(key);
    }
    result[key] = entry.slice(eqIndex + 1);
  }
  return result;
}

export function readReplayCliEnvEntries(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((value): value is string => typeof value === 'string')
    : [];
}

export function readReplayShellEnvSource(
  raw: unknown,
  fallbackEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const result: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string') result[key] = value;
    }
    return result;
  }
  return fallbackEnv;
}

// `${NAME}` / `${NAME:-fallback}` / `\${` interpolation, as a single-pass
// scanner rather than a regex: the regex form's fallback group rescans to the
// end of the string for every `${NAME:-` prefix of an unclosed input, which is
// quadratic on adversarial lines (CodeQL js/polynomial-redos). An unclosed
// fallback aborts the whole scan instead — escape pairs align identically from
// every later candidate start, so no later candidate can close either, and the
// regex's per-candidate passthrough collapses to one literal tail.
type ParsedInterpolation = { key: string; fallback: string | undefined; end: number };

function isInterpolationNameStart(ch: string): boolean {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_';
}

function isInterpolationNameChar(ch: string): boolean {
  return isInterpolationNameStart(ch) || (ch >= '0' && ch <= '9') || ch === '.';
}

function isLineTerminator(ch: string): boolean {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

// A failed fallback scan reports how far it got (`abortEnd`) so the caller can
// emit that span verbatim and resume after it instead of re-parsing from the
// next candidate: escape pairs align identically from every candidate start
// inside the span, so none of them can terminate where this scan could not —
// re-scanning them would only repeat the same failure (and turn adversarial
// inputs quadratic, the CodeQL finding this scanner exists to prevent).
type FailedInterpolation = { abortEnd: number };

function parseInterpolation(
  raw: string,
  start: number,
): ParsedInterpolation | FailedInterpolation | null {
  const nameEnd = readInterpolationNameEnd(raw, start + 2);
  if (nameEnd === null) return null;
  const key = raw.slice(start + 2, nameEnd);
  if (raw[nameEnd] === '}') return { key, fallback: undefined, end: nameEnd + 1 };
  if (raw[nameEnd] !== ':' || raw[nameEnd + 1] !== '-') return null;
  return readInterpolationFallback(raw, key, nameEnd + 2);
}

/** The index just past a variable name starting at `start`, or `null` when none starts there. */
function readInterpolationNameEnd(raw: string, start: number): number | null {
  if (start >= raw.length || !isInterpolationNameStart(raw[start]!)) return null;
  let end = start + 1;
  while (end < raw.length && isInterpolationNameChar(raw[end]!)) end += 1;
  return end;
}

/** The `:-fallback}` text from `start`, with `\` escapes applied. */
function readInterpolationFallback(
  raw: string,
  key: string,
  start: number,
): ParsedInterpolation | FailedInterpolation {
  let fallback = '';
  let i = start;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '}') return { key, fallback, end: i + 1 };
    if (ch !== '\\') {
      fallback += ch;
      i += 1;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) return { abortEnd: raw.length };
    if (isLineTerminator(next)) return { abortEnd: i + 2 };
    fallback += next;
    i += 2;
  }
  return { abortEnd: raw.length };
}

/**
 * The script text that `resolveReplayString` reads back as `literal`. Every `${` gains the `\${`
 * escape, except where an exact `${NAME}` placeholder for a name in `livePlaceholders` starts.
 */
function escapeReplayLiteral(literal: string, livePlaceholders: ReadonlySet<string>): string {
  let out = '';
  let i = 0;
  for (let start = literal.indexOf('${'); start >= 0; start = literal.indexOf('${', i)) {
    out += literal.slice(i, start);
    const end = literal.indexOf('}', start + 2);
    if (end >= 0 && livePlaceholders.has(literal.slice(start + 2, end))) {
      out += literal.slice(start, end + 1);
      i = end + 1;
      continue;
    }
    out += '\\${';
    i = start + 2;
  }
  return out + literal.slice(i);
}

export function resolveReplayString(
  raw: string,
  scope: ReplayVarScope,
  loc: { file: string; line: number },
): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const step = readReplayStringStep(raw, i, scope, loc);
    out += step.text;
    i = step.next;
  }
  return out;
}

/** The resolved text of the token at `i`: an escape, an interpolation, or one literal character. */
function readReplayStringStep(
  raw: string,
  i: number,
  scope: ReplayVarScope,
  loc: { file: string; line: number },
): { text: string; next: number } {
  if (raw[i] === '\\' && raw.startsWith('${', i + 1)) return { text: '${', next: i + 3 };
  if (raw[i] !== '$' || raw[i + 1] !== '{') return { text: raw[i]!, next: i + 1 };
  const parsed = parseInterpolation(raw, i);
  if (parsed === null) return { text: '$', next: i + 1 };
  if ('abortEnd' in parsed) return { text: raw.slice(i, parsed.abortEnd), next: parsed.abortEnd };
  return { text: resolveInterpolationValue(parsed, scope, loc), next: parsed.end };
}

function resolveInterpolationValue(
  { key, fallback }: ParsedInterpolation,
  scope: ReplayVarScope,
  loc: { file: string; line: number },
): string {
  if (Object.prototype.hasOwnProperty.call(scope.values, key)) {
    if (isReservedNamespaceKey(key)) (scope.expandedBuiltinNames ??= new Set()).add(key);
    return String(scope.values[key]);
  }
  if (fallback !== undefined) return fallback;
  throw new AppError('INVALID_ARGS', `Unresolved variable \${${key}} at ${loc.file}:${loc.line}.`);
}

export function resolveReplayAction(
  action: SessionAction,
  scope: ReplayVarScope,
  loc: { file: string; line: number },
): SessionAction {
  const positionals = action.positionals.map((token) => resolveReplayString(token, scope, loc));
  const flags = resolveStringProps(action.flags, scope, loc) ?? {};
  const { waitTimeoutFromFlag, ...resolvedAction } = action;
  if (waitTimeoutFromFlag) {
    assertWaitTimeoutOperands(positionals.slice(0, -1), loc.line);
    if (!/^\d+$/.test(positionals.at(-1) ?? '')) {
      throw new AppError('INVALID_ARGS', `wait on line ${loc.line} requires digits for --timeout.`);
    }
  }
  return {
    ...resolvedAction,
    positionals,
    flags,
    runtime: resolveStringProps(action.runtime, scope, loc),
  };
}

function resolveStringProps<T extends object>(
  obj: T | undefined,
  scope: ReplayVarScope,
  loc: { file: string; line: number },
): T | undefined {
  if (!obj) return obj;
  return resolveStringValue(obj, scope, loc) as T;
}

/**
 * The inverse of `resolveReplayAction`, over exactly the fields it interpolates: every `${` in the
 * written action is escaped, except the `${NAME}` placeholders named in `livePlaceholders`.
 */
export function escapeReplayAction(
  action: SessionAction,
  livePlaceholders: ReadonlySet<string>,
): SessionAction {
  const escape = (value: unknown): unknown => escapeStringValue(value, livePlaceholders);
  return {
    ...action,
    positionals: action.positionals.map((token) => escapeReplayLiteral(token, livePlaceholders)),
    flags: (escape(action.flags) as SessionAction['flags'] | undefined) ?? {},
    runtime: escape(action.runtime) as SessionAction['runtime'],
  };
}

function escapeStringValue(value: unknown, livePlaceholders: ReadonlySet<string>): unknown {
  if (typeof value === 'string') return escapeReplayLiteral(value, livePlaceholders);
  if (Array.isArray(value)) return value.map((entry) => escapeStringValue(entry, livePlaceholders));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        escapeStringValue(entry, livePlaceholders),
      ]),
    );
  }
  return value;
}

function resolveStringValue(
  value: unknown,
  scope: ReplayVarScope,
  loc: { file: string; line: number },
): unknown {
  if (typeof value === 'string') return resolveReplayString(value, scope, loc);
  if (Array.isArray(value)) return value.map((entry) => resolveStringValue(entry, scope, loc));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, resolveStringValue(entry, scope, loc)]),
    );
  }
  return value;
}

/**
 * Values of every non-builtin scope variable, plus built-ins that were
 * expanded into a replay action. ADR 0012 forbids serializing expanded
 * variables into a divergence report. Tracking built-in expansion avoids
 * redacting ordinary static text that merely matches an unused runtime label.
 * Longest values first so overlapping values scrub deterministically.
 */
export function collectReplayScrubbableVarValues(
  scope: ReplayVarScope,
): Array<{ name: string; value: string }> {
  return Object.entries(scope.values)
    .filter(
      ([key, value]) =>
        value.length > 0 && (!isReservedNamespaceKey(key) || scope.expandedBuiltinNames?.has(key)),
    )
    .map(([name, value]) => ({ name, value }))
    .sort((a, b) => b.value.length - a.value.length);
}
