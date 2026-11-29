import { isSourceCheckoutProjectRoot } from './version.ts';

/**
 * Which tree a daemon's code came from, and so what could have changed it since the
 * version it reports.
 */
export type DaemonCodeOrigin = 'installed' | 'checkout';

/** What a tree can prove about the daemon code it holds. */
export type DaemonCodeIdentity =
  | { origin: 'installed'; codeSignature?: undefined }
  | { origin: 'checkout'; codeSignature: string };

/**
 * The code identity of the daemon `entry` in the tree at `root`: the entry a running daemon loaded,
 * or the one a client would launch. A checkout without an entry signs as `'unknown'`.
 *
 * An installed tree carries no fingerprint at all, on purpose. Its bytes change on
 * install and not on edit, and every install of one published version is the same
 * artifact, so the version is the whole of the identity it can offer: `size:mtime`
 * cannot be a fingerprint of it, because an installer stamps a fresh mtime on every
 * file and two installs of identical bytes would then sign differently and replace
 * each other's daemon — live session with it (#2458). A source checkout is the tree
 * whose code moves under a version that does not, so it keeps a fingerprint.
 *
 * That fingerprint goes through the stat-validated cache (`code-signature-cache.ts`), which
 * replays the identical signature from `statSync` alone. Walking the graph means reading every
 * module: a dist entry is a bundle of ~130 chunks (~11 MB) and costs ~12 ms per walk, and a source
 * entry's ~1,500 modules cost tens of milliseconds. The cache loads on demand, which is why this
 * is async: only the checkout arm can reach it, and a static import would put it, the walker and
 * its atomic-publish dependency in the startup closure of every process that cannot use them
 * (`eager-closure-budgets.ts`).
 */
export async function resolveDaemonCodeIdentity({
  entry,
  root,
}: {
  entry: string | undefined;
  root: string;
}): Promise<DaemonCodeIdentity> {
  if (!isSourceCheckoutProjectRoot(root)) return { origin: 'installed' };
  if (!entry) return { origin: 'checkout', codeSignature: 'unknown' };
  const { resolveCachedDaemonCodeSignature } = await import('./code-signature-cache.ts');
  return { origin: 'checkout', codeSignature: resolveCachedDaemonCodeSignature(entry, root) };
}
