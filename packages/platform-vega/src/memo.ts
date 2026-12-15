/**
 * The promise cached for `key`, or a new one from `start`. A promise that rejects is dropped, so the next caller
 * starts again instead of sharing an old failure.
 */
export function memoizeUntilRejected<K, V>(
  cache: Map<K, Promise<V>>,
  key: K,
  start: () => Promise<V>,
): Promise<V> {
  const cached = cache.get(key);
  if (cached) return cached;
  const started = start();
  cache.set(key, started);
  started.catch(() => {
    if (cache.get(key) === started) cache.delete(key);
  });
  return started;
}
