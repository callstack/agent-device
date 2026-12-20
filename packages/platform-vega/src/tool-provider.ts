import type {
  VegaInputSurface,
  VegaToolProvider,
} from '@agent-device/contracts/vega-tool-provider';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { createScopedProvider } from '@agent-device/kernel/scoped-provider';
import { shellQuote } from '@agent-device/kernel/device-shell';
import type { VegaCommandOptions } from './command-host.ts';
import type { VegaToolbox } from './toolbox.ts';
import { isVdaRouteRefusal } from './vda-target.ts';

/**
 * inputd-cli's own default holds a key ~340 ms. A 40 ms hold activates Select as well as the arrows on Vega OS 2.0,
 * on the Virtual Device and on hardware.
 */
const REMOTE_PRESS_HOLD_MS = 40;

/** A component id is its package id and the component's name: `com.example.app.main` is in `com.example.app`. */
function packageIdOf(componentId: string): string {
  const lastDot = componentId.lastIndexOf('.');
  return lastDot > 0 ? componentId.slice(0, lastDot) : componentId;
}

function surfaceKey({ deviceId, appName }: VegaInputSurface): string {
  return JSON.stringify([deviceId, appName]);
}

/** Every Vega CLI and device command one request makes, shaped the way the Vega family asks for it. */
export function createVegaToolProvider({
  commands,
  deviceShell,
  toolkit,
}: VegaToolbox): VegaToolProvider {
  const run = async (args: string[], options?: VegaCommandOptions) =>
    await commands.run(args, options);
  // The vda lookup refuses before it sends anything, so the CLI route cannot run a command twice.
  const onDeviceElseCli = async (
    deviceId: string,
    command: string,
    cliArgs: string[],
    options?: VegaCommandOptions,
  ) => {
    try {
      return await deviceShell.run(deviceId, command, options);
    } catch (error) {
      if (!isVdaRouteRefusal(error)) throw error;
      return await run(cliArgs, options);
    }
  };
  return {
    isAvailable: async (signal) => Boolean(await commands.resolveExecutable(signal)),
    version: async (options) => await run(['--version'], options),
    listDevices: async (options) => await run(['device', 'list'], options),
    checkConnected: async (deviceId, options) =>
      await run(['device', 'is-connected', '--device', deviceId], options),
    // The device's own lifecycle tools, which the Vega CLI calls too: through the open device shell they
    // answer in ~100 ms where a Vega CLI start costs ~2 s. A device no vda shell reaches keeps the CLI route.
    launchApp: async (deviceId, appName, options) =>
      await onDeviceElseCli(
        deviceId,
        `vmsgr send ${shellQuote(`pkg://${appName}`)}`,
        ['device', 'launch-app', '--device', deviceId, '--appName', appName],
        options,
      ),
    terminateApp: async (deviceId, appName, options) =>
      await onDeviceElseCli(
        deviceId,
        `vlcm terminate-app --pkg-id ${shellQuote(packageIdOf(appName))} --force`,
        ['device', 'terminate-app', '--device', deviceId, '--appName', appName],
        options,
      ),
    pressRemote: async (deviceId, key, durationMs, options) => {
      const press = `inputd-cli button_press ${key} --holdDuration ${durationMs ?? REMOTE_PRESS_HOLD_MS}`;
      return await onDeviceElseCli(
        deviceId,
        press,
        ['device', 'run-cmd', '--device', deviceId, '--command', press],
        options,
      );
    },
    // Each inputd-cli start costs ~150 ms on hardware; deletes started 80 ms apart overlap without dropping
    // keys, which closer starts do, and their order does not matter.
    pressDelete: async (deviceId, repeat, options) =>
      await deviceShell.run(
        deviceId,
        `for i in $(seq 1 ${repeat}); do inputd-cli button_press KEY_DELETE --holdDuration ${REMOTE_PRESS_HOLD_MS} & sleep 0.08; done; wait`,
        options,
      ),
    callToolkit: async (deviceId, request, options) =>
      await toolkit.call(deviceId, request, options),
    sendText: async (deviceId, text, { holdShift, intervalMs }, options) =>
      await deviceShell.run(
        deviceId,
        [
          'inputd-cli send_text',
          shellQuote(text),
          ...(holdShift ? ['--holdShift'] : []),
          ...(intervalMs === undefined ? [] : ['--interval', String(intervalMs)]),
        ].join(' '),
        { ...options, carriesText: true },
      ),
    takesKeysInPlace: (surface) =>
      deviceShell.surfacesWithoutKeyboardDialog.has(surfaceKey(surface)),
    noteTakesKeysInPlace: (surface) => {
      deviceShell.surfacesWithoutKeyboardDialog.add(surfaceKey(surface));
    },
    touch: async (deviceId, { x, y }, options) =>
      await deviceShell.run(deviceId, `inputd-cli touch ${x} ${y}`, options),
  };
}

const VEGA_TOOL_PROVIDER_REFUSAL_REASONS = {
  // A Vega CLI call reached the scope default without a host-bound provider.
  adapterHostUnbound: { reason: 'vega-adapter-host-unbound' },
} as const satisfies ReasonTable<'Vega CLI adapter'>;

/**
 * The scope default for callers that name no provider. Every composed route (the plugin interactor
 * wrapper, doctor's toolbox-bound provider) enters its own provider before a command runs, so
 * reaching this default means the caller forgot to bind one — refuse instead of spawning a CLI no
 * host was asked about (#3794).
 */
function unboundVegaToolProvider(): VegaToolProvider {
  const refuse = async (): Promise<never> => {
    throw new AppError('COMMAND_FAILED', 'The Vega CLI provider is not bound to a host.', {
      reason: VEGA_TOOL_PROVIDER_REFUSAL_REASONS.adapterHostUnbound.reason,
    });
  };
  return {
    isAvailable: refuse,
    version: refuse,
    listDevices: refuse,
    checkConnected: refuse,
    launchApp: refuse,
    terminateApp: refuse,
    pressRemote: refuse,
    pressDelete: refuse,
    callToolkit: refuse,
    sendText: refuse,
    takesKeysInPlace: () => false,
    noteTakesKeysInPlace: () => undefined,
    touch: refuse,
  };
}

const vegaToolProviderScope = createScopedProvider(unboundVegaToolProvider());

export function resolveVegaToolProvider(provider?: VegaToolProvider): VegaToolProvider {
  return vegaToolProviderScope.resolve(provider);
}

export function hasScopedVegaToolProvider(): boolean {
  return vegaToolProviderScope.hasScope();
}

export async function withVegaToolProvider<T>(
  provider: VegaToolProvider | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return await vegaToolProviderScope.run(provider, fn);
}
