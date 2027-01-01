import { beforeEach, vi } from 'vitest';

async function openRegistry(env: NodeJS.ProcessEnv, cwd: string) {
  const [{ resolveProviderPlugins, startProviderRegistry }, { storePluginCandidates }] =
    await Promise.all([
      vi.importActual<typeof import('@agent-device/plugins/registry')>(
        '@agent-device/plugins/registry',
      ),
      vi.importActual<typeof import('@agent-device/plugins/store')>('@agent-device/plugins/store'),
    ]);
  return startProviderRegistry(
    await resolveProviderPlugins(await storePluginCandidates(env)),
    { env, cwd },
    {},
    'replay-backends',
  );
}

beforeEach(async () => {
  const { bindReplayBackendResolver } = await vi.importActual<
    typeof import('@agent-device/replay-port/replay-backend-registry')
  >('@agent-device/replay-port/replay-backend-registry');
  // Tests can redirect the plugin home and working directory before the first replay.
  const env = { ...process.env };
  const cwd = process.cwd();
  let registry: ReturnType<typeof openRegistry> | undefined;
  let closed = false;
  function get() {
    if (closed) throw new Error('Replay requested after test teardown');
    return (registry ??= openRegistry(env, cwd));
  }
  await bindReplayBackendResolver(
    async (...args) => (await get()).resolveReplayBackend(...args),
    async (...args) => (await get()).resolveReplayExecution(...args),
  );
  return async () => {
    closed = true;
    if (!registry) return;
    // Replay already received any discovery failure. Only close can fail teardown.
    const opened = await registry.catch(() => undefined);
    await opened?.close();
  };
});
