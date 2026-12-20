import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/** One raw kernel identity answer, the shape agent-device's identity hook consumes. */
export type DarwinIdentityObservation = Readonly<{
  status: string;
  errno: string;
  state: string;
  birth: string;
  command: string | null;
  commandOutcome: string;
  commandErrno: string;
}>;

/** The bounded process reader: one pid's identity, and the pid/ppid listing for tree walks. */
export type DarwinIdentityObserver = Readonly<{
  observe(pid: number): DarwinIdentityObservation;
  list(): ReadonlyArray<{ pid: number; ppid: number }>;
}>;

/**
 * The store's plugin contract: one darwin-identity claim carrying the lazy observer factory. The
 * process loader calls the factory and registers what it answers; enumerating plugins never loads
 * the addon.
 */
function darwinIdentityPlugin(): {
  apiVersion: 3;
  contributes: readonly [
    {
      kind: 'darwin-identity';
      createObserver(): DarwinIdentityObserver;
    },
  ];
} {
  return {
    apiVersion: 3,
    contributes: [
      {
        kind: 'darwin-identity',
        createObserver: () => {
          // The source layout (src/) and the bundled layout (dist/) both sit one level under the
          // package root, so one relative artifact path serves both. A missing artifact is ENOENT:
          // the plugin was installed without its build, and the errno names it.
          const artifact = path.resolve(
            import.meta.dirname,
            '..',
            'native',
            'darwin-process-identity.node',
          );
          statSync(artifact);
          return createRequire(import.meta.url)(artifact) as DarwinIdentityObserver;
        },
      },
    ],
  };
}

export { darwinIdentityPlugin as default };
