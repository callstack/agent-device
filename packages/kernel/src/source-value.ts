import { AppError } from '@agent-device/kernel/errors';

export type SourceValueDefinition = {
  type: 'boolean' | 'int' | 'number' | 'enum' | 'string' | 'stringList' | 'booleanOrString';
  multiple?: boolean;
  enumValues?: readonly string[];
  min?: number;
  max?: number;
  setValue?: unknown;
};

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && [...value].every((item) => typeof item === 'string');
}

const BOOLEAN_TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const BOOLEAN_FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

export function buildPrimaryEnvVarName(key: string): string {
  return `AGENT_DEVICE_${key
    .replaceAll(/([A-Z])/g, '_$1')
    .replaceAll(/[^A-Za-z0-9_]/g, '_')
    .toUpperCase()}`;
}

// fallow-ignore-next-line complexity
export function parseSourceValue(
  definition: SourceValueDefinition,
  value: unknown,
  sourceLabel: string,
  rawKey: string,
): unknown {
  if (definition.multiple) {
    const rawValues = Array.isArray(value) ? value : [value];
    return rawValues.map((entry) =>
      parseSourceValue(
        {
          ...definition,
          multiple: false,
        },
        entry,
        sourceLabel,
        rawKey,
      ),
    );
  }

  if (definition.type === 'boolean') {
    return parseBooleanValue(value, sourceLabel, rawKey);
  }
  if (definition.type === 'booleanOrString') {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string' && parseBooleanLiteral(value) !== undefined) {
      return parseBooleanLiteral(value);
    }
    if (typeof value === 'string' && value.trim().length > 0) return value;
    throw new AppError(
      'INVALID_ARGS',
      `Invalid value for "${rawKey}" in ${sourceLabel}. Expected boolean or non-empty string.`,
    );
  }
  if (definition.type === 'stringList') {
    if (isStringList(value)) return value;
    throw new AppError(
      'INVALID_ARGS',
      `Invalid value for "${rawKey}" in ${sourceLabel}. Expected an array of strings.`,
    );
  }
  if (definition.type === 'string') {
    if (typeof value === 'string' && value.trim().length > 0) return value;
    throw new AppError(
      'INVALID_ARGS',
      `Invalid value for "${rawKey}" in ${sourceLabel}. Expected non-empty string.`,
    );
  }
  if (definition.type === 'enum') {
    if (definition.setValue !== undefined) {
      return parseEnumSetValue(definition, value, sourceLabel, rawKey);
    }
    if (typeof value !== 'string' || !definition.enumValues?.includes(value)) {
      throw new AppError(
        'INVALID_ARGS',
        `Invalid value for "${rawKey}" in ${sourceLabel}. Expected ${describeAcceptedValues(definition)}.`,
      );
    }
    return value;
  }
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (
    typeof parsed !== 'number' ||
    !Number.isFinite(parsed) ||
    (definition.type === 'int' && !Number.isInteger(parsed)) ||
    (typeof definition.min === 'number' && parsed < definition.min) ||
    (typeof definition.max === 'number' && parsed > definition.max)
  ) {
    throw new AppError(
      'INVALID_ARGS',
      `Invalid value for "${rawKey}" in ${sourceLabel}. Expected ${describeAcceptedValues(definition)}.`,
    );
  }
  return parsed;
}

/**
 * The values an enum or numeric definition accepts, as an env var or a config key reads them:
 * `integer from 100 to 120000`, `number >= 0.01`, `one of: auto, socket`. A CLI int flag floors a
 * fraction instead of refusing it, so its parser words the bounds as a number rounded down.
 */
export function describeAcceptedValues(definition: SourceValueDefinition): string {
  if (definition.type === 'enum') return `one of: ${definition.enumValues?.join(', ')}`;
  const kind = definition.type === 'int' ? 'integer' : 'number';
  const { min, max } = definition;
  if (min !== undefined && max !== undefined) return `${kind} from ${min} to ${max}`;
  if (min !== undefined) return `${kind} >= ${min}`;
  if (max !== undefined) return `${kind} <= ${max}`;
  return kind;
}

function parseBooleanValue(value: unknown, sourceLabel: string, rawKey: string): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const parsed = parseBooleanLiteral(value);
    if (parsed !== undefined) return parsed;
  }
  throw new AppError(
    'INVALID_ARGS',
    `Invalid value for "${rawKey}" in ${sourceLabel}. Expected boolean.`,
  );
}

export function parseBooleanLiteral(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (BOOLEAN_TRUE_VALUES.has(normalized)) return true;
  if (BOOLEAN_FALSE_VALUES.has(normalized)) return false;
  return undefined;
}

// fallow-ignore-next-line complexity
function parseEnumSetValue(
  definition: SourceValueDefinition,
  value: unknown,
  sourceLabel: string,
  rawKey: string,
): unknown {
  const expectedValue = definition.setValue;
  if (value === expectedValue) return expectedValue;
  if (typeof value === 'string') {
    const normalized = value.trim();
    if (normalized === '' || normalized === 'true' || normalized === '1') return expectedValue;
    if (normalized === 'false' || normalized === '0') return undefined;
  }
  if (value === true) return expectedValue;
  if (value === false) return undefined;
  throw new AppError(
    'INVALID_ARGS',
    `Invalid value for "${rawKey}" in ${sourceLabel}. Expected boolean-like value for enum flag.`,
  );
}

export type EnvMap = Record<string, string | undefined>;

/**
 * The process-level inputs a host hands to the code it runs: the environment and working
 * directory. An entry point captures it once; everything below receives it.
 */
export type HostEnvironment = Readonly<{
  env: Readonly<EnvMap>;
  cwd: string;
}>;
