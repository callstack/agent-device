import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { DarwinIdentityObserver } from '@agent-device/host-kit/process';

/**
 * One owner's answer to "which reader do my local identity reads use": a lazy resolver caches the
 * resolved observer for the client or server that owns it, so two SDK clients with distinct hosts
 * in one process never share a first-home-wins answer, and the resolution happens at the first
 * read that needs it — never at process start or per request.
 */
export type IdentityReaderResolver = Readonly<{
  resolve(): Promise<DarwinIdentityObserver | undefined>;
}>;

// One import promise for every resolver: concurrent resolvers share the load instead of racing
// it, and the module loads at the first resolution, never at import time.
let identityPluginSync: Promise<typeof import('@agent-device/plugins/plugin-sync')> | undefined;

function loadIdentityPluginSync(): Promise<typeof import('@agent-device/plugins/plugin-sync')> {
  identityPluginSync ??= import('@agent-device/plugins/plugin-sync');
  return identityPluginSync;
}

export function createIdentityReaderResolver(
  host: Pick<HostEnvironment, 'env'>,
): IdentityReaderResolver {
  let resolving: Promise<DarwinIdentityObserver | undefined> | undefined;
  return {
    resolve: () => {
      resolving ??= (async () => {
        const { resolveDarwinIdentityReader } = await loadIdentityPluginSync();
        return await resolveDarwinIdentityReader(host.env);
      })();
      return resolving;
    },
  };
}

/**
 * Runs `task` inside an identity scope bound to the resolver's cached observer: every read in the
 * task answers from that observer. An empty observer binds too — the scope then shadows any
 * process-wide binding and the reads answer from the process table, exactly as before the plugin
 * existed. No global binding happens here; the daemon keeps its own.
 */
export async function withScopedIdentityReader<T>(
  resolver: IdentityReaderResolver,
  task: () => Promise<T>,
): Promise<T> {
  const observer = await resolver.resolve();
  const { bindDarwinIdentityObserver, runWithDarwinIdentityScope } =
    await import('@agent-device/host-kit/process');
  return await runWithDarwinIdentityScope(async () => {
    bindDarwinIdentityObserver(observer);
    return await task();
  });
}
