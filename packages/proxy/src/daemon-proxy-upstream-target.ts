/** The forward target one upstream daemon answers at. Endpoint and token are one fact. */
export type ProxyUpstreamTarget = Readonly<{ baseUrl: string; token: string }>;

/**
 * Re-resolves the daemon to forward to before the proxy forwards a request. The embedder owns the
 * resolution behind it — its managed-daemon rules, ownership and idle policy; the proxy owns when
 * it runs. One resolution runs at a time and every caller shares its result, so a burst of requests
 * neither duplicates the work nor forwards through the stale target while a replacement is being
 * resolved.
 */
export type ProxyUpstreamResolve = () => Promise<ProxyUpstreamTarget>;

export type ProxyUpstreamRebind = Readonly<{
  /** The forward target every route reads per request, so one rebind reaches requests in flight. */
  current(): ProxyUpstreamTarget;
  /** Resolves the target through the shared resolution and rebinds it. */
  resolve(): Promise<ProxyUpstreamTarget>;
}>;

export function createProxyUpstreamRebind(
  initial: ProxyUpstreamTarget,
  resolve: ProxyUpstreamResolve,
): ProxyUpstreamRebind {
  let target = initial;
  let pending: Promise<ProxyUpstreamTarget> | undefined;
  return {
    current: () => target,
    resolve: () => {
      pending ??= resolve()
        .then((resolved) => {
          // The assignment is the rebind: every route reads `current()` per request.
          target = resolved;
          return resolved;
        })
        .finally(() => {
          // A finished resolution is dropped, so a later re-resolution runs again.
          pending = undefined;
        });
      return pending;
    },
  };
}
