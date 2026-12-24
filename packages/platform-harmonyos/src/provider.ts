import type { PlatformHost } from 'agent-device/plugins';
import type {
  HarmonyProviderBinding,
  HarmonyServerEndpoint,
} from '@agent-device/contracts/platform-plugin';
import { createHarmonyInteractor } from './interactor.ts';
import { createHarmonyToolbox } from './toolbox.ts';

export function bindHarmonyProvider(
  host: PlatformHost,
  endpoint: () => HarmonyServerEndpoint,
): HarmonyProviderBinding {
  const toolbox = createHarmonyToolbox(host, endpoint);
  return {
    async serverCommand() {
      const { executable } = await toolbox.commands.resolveHdc();
      const env = await toolbox.commands.environment();
      return { executable, args: ['-m', '-s', '127.0.0.1:' + endpoint().port], env };
    },
    launch: toolbox.hdc.launch,
    getInteractor: (device, runner) => createHarmonyInteractor(toolbox, device, runner),
    async loadRuntime(runtimeHost, owner, ownsDevice) {
      const { createHarmonyPlatformRuntime } = await import('./runtime.ts');
      return createHarmonyPlatformRuntime(runtimeHost, toolbox, owner, ownsDevice);
    },
  };
}
