import { AppError } from '@agent-device/kernel/errors';
import type { MaestroObservation } from './engine-types.ts';

export type MaestroExecutionContext = ReturnType<typeof createMaestroExecutionContext>;

export function createMaestroExecutionContext(
  defaults: Record<string, string | number | boolean> = {},
  runtimeOverrides: Record<string, string> = {},
) {
  const overrides = { ...runtimeOverrides };
  // Flow config and runFlow env values are stack-scoped; script output variables persist.
  let persistentValues = stringifyValues(defaults);
  const scopes: Record<string, string>[] = [];
  let cachedValues: Readonly<Record<string, string>> | undefined;
  let generation = 0;
  let observation: MaestroObservation | undefined;

  return {
    get values(): Readonly<Record<string, string>> {
      return currentValues();
    },
    get generation(): number {
      return generation;
    },
    get observation(): MaestroObservation | undefined {
      return observation?.generation === generation ? observation : undefined;
    },
    enter(scopedValues: Record<string, string | number | boolean> = {}): () => void {
      const resolved = resolveScopedValues(scopedValues);
      scopes.push(resolved);
      cachedValues = undefined;
      return () => {
        const current = scopes.pop();
        if (current !== resolved) {
          throw new AppError(
            'COMMAND_FAILED',
            'Maestro environment scopes were left out of order.',
          );
        }
        cachedValues = undefined;
      };
    },
    merge(output: Record<string, string>): void {
      persistentValues = { ...persistentValues, ...output };
      cachedValues = undefined;
    },
    replaceOutput(output: Record<string, string>): void {
      const next: Record<string, string> = {};
      for (const [key, value] of Object.entries(persistentValues)) {
        if (key === 'output' || key.startsWith('output.')) continue;
        next[key] = value;
      }
      Object.assign(next, output);
      persistentValues = next;
      cachedValues = undefined;
    },
    recordObservation(next: MaestroObservation): void {
      if (next.generation !== generation) {
        throw new AppError(
          'COMMAND_FAILED',
          `Maestro observation generation ${next.generation} does not match ${generation}.`,
        );
      }
      observation = next;
    },
    invalidateObservation(): void {
      generation += 1;
      observation = undefined;
    },
    resolve(value: string): string {
      return unescapeInterpolation(resolveValue(value, currentValues()));
    },
    resolveDeferred(value: string): string {
      return resolveValue(value, currentValues(), new Set(), false);
    },
  };

  function currentValues(): Readonly<Record<string, string>> {
    if (cachedValues) return cachedValues;
    const scoped = scopes.reduce((values, scope) => ({ ...values, ...scope }), {
      ...persistentValues,
    });
    cachedValues = { ...scoped, ...overrides };
    return cachedValues;
  }

  function resolveScopedValues(
    scopedValues: Record<string, string | number | boolean>,
  ): Record<string, string> {
    const rawValues = stringifyValues(scopedValues);
    const resolved: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawValues)) {
      resolved[key] = resolveValue(
        value,
        {
          ...currentValues(),
          ...rawValues,
          ...resolved,
          ...overrides,
        },
        new Set(),
        false,
      );
    }
    return resolved;
  }
}

function stringifyValues(
  values: Record<string, string | number | boolean>,
): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value)]));
}

function resolveValue(
  value: string,
  values: Readonly<Record<string, string>>,
  resolving = new Set<string>(),
  failOnUnresolved = true,
): string {
  const variable = /(?<!\\)\$\{([A-Za-z_][A-Za-z0-9_.]*)\}/g;
  const resolved = value.replaceAll(variable, (match, key: string, offset: number) => {
    if (!Object.hasOwn(values, key)) {
      if (!failOnUnresolved) return match;
      throw new AppError('INVALID_ARGS', `Maestro variable "${key}" is not defined.`);
    }
    if (resolving.has(key)) {
      if (!failOnUnresolved) return match;
      throw new AppError('INVALID_ARGS', `Maestro variable "${key}" has a cyclic reference.`);
    }
    const resolved = resolveValue(
      values[key]!,
      values,
      new Set([...resolving, key]),
      failOnUnresolved,
    );
    // A trailing backslash would escape a `${` that stays unresolved after it.
    const escapesNext =
      !failOnUnresolved &&
      resolved.endsWith('\\') &&
      resolveValue(value.slice(offset + match.length), values, resolving, false).startsWith('${');
    return escapesNext ? match : resolved;
  });
  if (failOnUnresolved) assertNoUnsupportedInterpolation(value.replaceAll(variable, '$1'));
  return resolved;
}

/** Whether `value` holds a `${` that no backslash escapes. */
export function hasLiveInterpolation(value: string): boolean {
  return /(?<!\\)\$\{/.test(value);
}

// Scoped values are resolved again when used, so only the final result drops the backslash.
function unescapeInterpolation(value: string): string {
  return value.replaceAll(/\\(\$\{[^$]*\})/g, '$1');
}

function assertNoUnsupportedInterpolation(value: string): void {
  const interpolation = /(?<!\\)\$\{[^{}]*\}/g;
  for (const match of value.matchAll(interpolation)) {
    throw new AppError(
      'INVALID_ARGS',
      `Maestro interpolation "${match[0]}" is unresolved or unsupported.`,
    );
  }
}
