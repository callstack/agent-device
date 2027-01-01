import { AsyncLocalStorage } from 'node:async_hooks';
import type { IosTargetActivation } from '@agent-device/kernel/snapshot';

/**
 * The first foreground repair that one request's own runner commands made (#2682). The daemon opens a
 * scope for every routed request whose command discloses a repair, and the runner client records into
 * the scope it runs in, because most commands project the runner's answer to a shape with no room for
 * the fact. Outside a scope it records nothing, so a repair never reaches another request.
 *
 * A request that runs inside another one, such as the click of `find <text> click`, joins the scope
 * that is open, so the answer names one repair. `batch`, `replay` and `test` open none, so each of
 * their steps has its own.
 */
const requestRepair = new AsyncLocalStorage<{ first?: IosTargetActivation }>();

export async function runInTargetActivationScope<T>(task: () => Promise<T>): Promise<T> {
  if (requestRepair.getStore()) return await task();
  return await requestRepair.run({}, task);
}

export function recordTargetActivation(fact: IosTargetActivation): void {
  const repair = requestRepair.getStore();
  if (repair) repair.first ??= fact;
}

export function firstTargetActivation(): IosTargetActivation | undefined {
  return requestRepair.getStore()?.first;
}
