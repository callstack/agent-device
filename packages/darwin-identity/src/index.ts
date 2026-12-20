import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * The identity contract is core's: the plugin imports it as types only, so the declaration stays
 * standalone — a type import is erased at build, and the published artifact carries no dependency
 * on the process that loads it.
 */
import type {
  DarwinIdentityObservation,
  DarwinIdentityObserver,
} from '@agent-device/host-kit/process';

export type { DarwinIdentityObservation, DarwinIdentityObserver };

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
