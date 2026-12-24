import type { PlatformHost } from 'agent-device/plugins';
import type { HarmonyProviderBinding } from '@agent-device/contracts/platform-plugin';
import { createHarmonyInteractor } from './interactor.ts';
import { createHarmonyToolbox } from './toolbox.ts';

/** HDC locks its server PID in TMPDIR even when the server port is unique. */
export function bindHarmonyProvider(
  host: PlatformHost,
  port: number,
  directory: string,
): HarmonyProviderBinding {
  const address = '127.0.0.1:' + port;
  const env = { ...host.env, TMPDIR: directory, OHOS_HDC_SERVER_PORT: String(port) };
  const server = createHarmonyToolbox({ ...host, env });
  // Client-only mode prevents a command from starting a detached server after a disconnect.
  const client = createHarmonyToolbox({ ...host, env }, address);
  return {
    async startServer() {
      const executable = await server.commands.resolveHdc();
      return server.commands.start(executable, ['-m', '-s', address], {
        output: { write: async () => {}, [Symbol.asyncDispose]: async () => {} },
      });
    },
    launch: client.hdc.launch,
    getInteractor: (device, runner) => createHarmonyInteractor(client, device, runner),
    async loadRuntime(runtimeHost, owner, ownsDevice) {
      const { createHarmonyPlatformRuntime } = await import('./runtime.ts');
      return createHarmonyPlatformRuntime(runtimeHost, client, owner, ownsDevice);
    },
  };
}
