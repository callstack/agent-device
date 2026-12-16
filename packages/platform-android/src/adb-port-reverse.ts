import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { withKeyedLock } from '@agent-device/kernel/keyed-lock';
import { androidAdbResultError } from './adb-failure.ts';
import { normalizeAndroidAdbProvider } from './adb-provider-normalization.ts';
import type {
  AndroidAdbExecutor,
  AndroidAdbProvider,
  AndroidPortReverseEndpoint,
  AndroidPortReverseMapping,
  AndroidPortReverseOptions,
  AndroidPortReverseProvider,
} from './adb-transport.ts';

export const ANDROID_LOCALHOST_URL_REVERSE_OWNER = 'localhost-url';

// Port-reverse ownership: an owner-tracked manager over a provider's reverse capability (or an
// exec-backed fallback), so concurrent sessions cannot silently steal each other's mappings.

export type AndroidExecPortReverseOptions = Readonly<{
  /**
   * Refuses to replace any existing device mapping, including one this provider created
   * (`adb reverse --no-rebind`), for a device that other adb clients also drive. When
   * `adb reverse --list` shows the endpoint after a refusal, the provider throws `COMMAND_FAILED`
   * with `details.reason: 'android_port_reverse_rebind_refused'`; otherwise it throws the adb
   * failure.
   */
  noRebind?: boolean;
}>;

/** Why an owner-tracked port reverse refuses to touch the device's mapping table. */
const PORT_REVERSE_REASONS = {
  // The endpoint already has a device mapping, which a `--no-rebind` reverse never replaces.
  rebindRefused: { reason: 'android_port_reverse_rebind_refused', commands: ['open'] },
} as const satisfies ReasonTable<'android adb port reverse'>;
type ReverseManager = AndroidPortReverseProvider & {
  acquire(
    mapping: AndroidPortReverseMapping & { ownerId: string },
  ): Promise<(transfer?: 'url') => Promise<void>>;
};
const managedAndroidPortReverseProviders = new WeakSet<AndroidPortReverseProvider>();

export function createAndroidPortReverseManager(
  provider: AndroidAdbProvider | AndroidAdbExecutor,
): ReverseManager;
/** Options reach only the exec-backed provider the manager builds over a bare executor. */
export function createAndroidPortReverseManager(
  adb: AndroidAdbExecutor,
  options: AndroidExecPortReverseOptions,
): ReverseManager;
export function createAndroidPortReverseManager(
  provider: AndroidAdbProvider | AndroidAdbExecutor,
  options?: AndroidExecPortReverseOptions,
): ReverseManager {
  const normalized = normalizeAndroidAdbProvider(provider);
  if (normalized.reverse && managedAndroidPortReverseProviders.has(normalized.reverse)) {
    return normalized.reverse as ReverseManager;
  }
  const reverse =
    normalized.reverse ?? createExecAndroidPortReverseProvider(normalized.exec, options);
  const active = new Map<AndroidPortReverseEndpoint, AndroidPortReverseMapping>();
  const ensuring = new Map<string, Promise<unknown>>();
  const manager: ReverseManager = {
    async acquire(mapping) {
      const { local, remote, ownerId } = mapping;
      try {
        await withKeyedLock(ensuring, local, async () => {
          const current = active.get(local);
          if (
            current?.ownerId === ANDROID_LOCALHOST_URL_REVERSE_OWNER &&
            current.remote === remote
          ) {
            const listed = (await reverse.list?.())?.find((item) => item.local === local);
            if (listed?.remote === remote && listed.ownerId === current.ownerId) return;
          }
          await manager.ensure(mapping, { noRebind: true });
        });
      } catch (error) {
        if (
          !(error instanceof AppError) ||
          error.details?.reason !== PORT_REVERSE_REASONS.rebindRefused.reason
        )
          throw error;
        const existing = error.details.existing as AndroidPortReverseMapping | undefined;
        if (existing?.local !== local || existing.remote !== remote || existing.ownerId)
          throw error;
        return async () => {};
      }
      return async (transfer) =>
        withKeyedLock(ensuring, local, async () => {
          if (active.get(local)?.ownerId !== ownerId) return;
          const current = reverse.list
            ? (await reverse.list()).find((item) => item.local === local)
            : active.get(local);
          if (current?.remote === remote && current.ownerId === ownerId) {
            if (transfer === 'url') {
              reverse.transferOwnership?.(local, ownerId, ANDROID_LOCALHOST_URL_REVERSE_OWNER);
              active.set(local, { ...current, ownerId: ANDROID_LOCALHOST_URL_REVERSE_OWNER });
              return;
            }
            await reverse.remove(local);
          }
          active.delete(local);
        });
    },
    async ensure(mapping, options) {
      await withKeyedLock(ensuring, mapping.local, async () => {
        const current = active.get(mapping.local);
        if (current && current.ownerId !== mapping.ownerId) {
          throw new AppError(
            'COMMAND_FAILED',
            `Android port reverse ${mapping.local} is already owned by ${current.ownerId ?? 'another session'}`,
            { current, requested: mapping },
          );
        }
        if (current?.remote === mapping.remote) {
          return;
        }
        await reverse.ensure(mapping, options);
        active.set(mapping.local, { ...mapping });
      });
    },
    async remove(local, options) {
      if (!active.has(local)) {
        await reverse.remove(local, options);
        return;
      }
      await reverse.remove(local, options);
      active.delete(local);
    },
    async removeAllOwned(ownerId, options) {
      const locals = [...active.values()]
        .filter((mapping) => mapping.ownerId === ownerId)
        .map((mapping) => mapping.local);
      if (locals.length === 0) {
        await reverse.removeAllOwned(ownerId, options);
        return;
      }
      for (const local of locals) {
        await reverse.remove(local, options);
        active.delete(local);
      }
    },
    async list(options) {
      return reverse.list ? await reverse.list(options) : [...active.values()];
    },
  };
  managedAndroidPortReverseProviders.add(manager);
  return manager;
}

export function createExecAndroidPortReverseProvider(
  adb: AndroidAdbExecutor,
  providerOptions: AndroidExecPortReverseOptions = {},
): AndroidPortReverseProvider {
  const bound = new Map<AndroidPortReverseEndpoint, AndroidPortReverseMapping>();
  const list = async (options?: AndroidPortReverseOptions) => {
    const result = await adb(['reverse', '--list'], {
      allowFailure: true,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
    if (result.exitCode !== 0)
      throw androidAdbResultError('Failed to inspect Android port reverses', result, {});
    const mappings = parseAndroidReverseList(result.stdout, bound);
    for (const [local, mapping] of bound) {
      if (!mappings.some((item) => item.local === local && item.remote === mapping.remote))
        bound.delete(local);
    }
    return mappings;
  };
  const remove = async (
    local: AndroidPortReverseEndpoint,
    options?: AndroidPortReverseOptions,
  ): Promise<void> => {
    const result = await adb(['reverse', '--remove', local], {
      allowFailure: true,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
    if (result.exitCode !== 0 && !isMissingReverseMapping(result.stdout, result.stderr)) {
      throw androidAdbResultError(`Failed to remove Android port reverse ${local}`, result, {
        local,
      });
    }
    bound.delete(local);
  };
  return {
    async ensure(mapping, options) {
      const noRebind = providerOptions.noRebind === true || options?.noRebind === true;
      const result = await adb(
        ['reverse', ...(noRebind ? ['--no-rebind'] : []), mapping.local, mapping.remote],
        { allowFailure: noRebind, signal: options?.signal, timeoutMs: options?.timeoutMs },
      );
      if (result.exitCode !== 0) {
        const existing = (await list(options)).find((listed) => listed.local === mapping.local);
        throw existing
          ? rebindRefusedError(mapping, existing)
          : androidAdbResultError(
              `Failed to ensure Android port reverse ${mapping.local}`,
              result,
              {
                local: mapping.local,
                remote: mapping.remote,
              },
            );
      }
      bound.set(mapping.local, { ...mapping });
    },
    remove,
    transferOwnership(local, ownerId, nextOwner) {
      const mapping = bound.get(local);
      if (mapping?.ownerId === ownerId) bound.set(local, { ...mapping, ownerId: nextOwner });
    },
    async removeAllOwned(ownerId, options) {
      const locals = [...bound]
        .filter(([, mapping]) => mapping.ownerId === ownerId)
        .map(([local]) => local);
      for (const local of locals) {
        await remove(local, options);
      }
    },
    list,
  };
}

function rebindRefusedError(
  requested: AndroidPortReverseMapping,
  existing: AndroidPortReverseMapping,
): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `Android port reverse ${requested.local} is already mapped on the device`,
    {
      reason: PORT_REVERSE_REASONS.rebindRefused.reason,
      requested,
      existing,
      hint: `agent-device does not replace an existing reverse mapping on a shared device. Remove the mapping that holds device ${requested.local}, or use another device port.`,
    },
  );
}

function parseAndroidReverseList(
  stdout: string,
  bound: ReadonlyMap<AndroidPortReverseEndpoint, AndroidPortReverseMapping>,
): AndroidPortReverseMapping[] {
  return stdout
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((parts): parts is [string, string, string] => parts.length >= 3)
    .map(([, local, remote]) => {
      const localEndpoint = local as AndroidPortReverseEndpoint;
      const owned = bound.get(localEndpoint);
      return {
        local: localEndpoint,
        remote: remote as AndroidPortReverseEndpoint,
        ownerId: owned && owned.remote === remote ? owned.ownerId : undefined,
      };
    });
}

function isMissingReverseMapping(stdout: string, stderr: string): boolean {
  const text = `${stdout}\n${stderr}`.toLowerCase();
  return text.includes('listener') && text.includes('not found');
}
