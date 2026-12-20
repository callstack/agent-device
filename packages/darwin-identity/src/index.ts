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

type AddonModule = DarwinIdentityObserver & {
  parseBuffer(buffer: Uint8Array): { outcome: string; errno: string; command: string | null };
};

// The source layout (src/) and the bundled layout (dist/) both sit one level under the package
// root, so one relative artifact path serves both.
function addonArtifact(): string {
  return path.resolve(import.meta.dirname, '..', 'native', 'darwin-process-identity.node');
}

export function createDarwinIdentityObserverFrom(artifact: string): DarwinIdentityObserver {
  // A missing artifact is ENOENT: the plugin was installed without its build, and the errno names it.
  statSync(artifact);
  return createRequire(import.meta.url)(artifact) as AddonModule;
}

export function createDarwinIdentityObserver(): DarwinIdentityObserver {
  return createDarwinIdentityObserverFrom(addonArtifact());
}

/** The store's plugin contract: one darwin-identity claim; the loader injects its observer. */
function darwinIdentityPlugin(): {
  apiVersion: 3;
  contributes: readonly [{ kind: 'darwin-identity' }];
} {
  return { apiVersion: 3, contributes: [{ kind: 'darwin-identity' }] };
}

export { darwinIdentityPlugin as default };
