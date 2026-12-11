import type { VegaToolProvider } from '@agent-device/contracts/vega-tool-provider';
import type { VegaTvRemoteKey } from '@agent-device/contracts/tv-remote';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { createScopedProvider } from '@agent-device/kernel/scoped-provider';
import type { VegaCommandOptions } from './command-host.ts';
import { noteSelectPressed } from './read-after-select.ts';
import type { VegaToolbox } from './toolbox.ts';

/** inputd-cli's own default holds a key ~340 ms; a navigation press needs no more than this. */
const REMOTE_PRESS_HOLD_MS = 40;

/**
 * On the Vega Virtual Device a briefly held Select sends the app to the background instead of activating the
 * focused item, and inputd's own default hold is not applied in a non-interactive shell, so Select is held as
 * long as inputd holds it by default.
 */
const SELECT_HOLD_MS = 350;

function holdFor(key: VegaTvRemoteKey, durationMs: number | undefined): number {
  return durationMs ?? (key === 'KEY_ENTER' ? SELECT_HOLD_MS : REMOTE_PRESS_HOLD_MS);
}

/**
 * The Automation Toolkit is a system service on every Vega device that listens only on the device
 * itself, so each JSON-RPC call is a `curl` run in the device shell.
 */
const TOOLKIT_URL = 'http://127.0.0.1:8383';
const TOOLKIT_TIMEOUT_SECONDS = 20;

function quoteForDeviceShell(text: string): string {
  return `'${text.replaceAll("'", String.raw`'\''`)}'`;
}

/** Every Vega CLI and device command one request makes, shaped the way the Vega family asks for it. */
export function createVegaToolProvider({ commands, deviceShell }: VegaToolbox): VegaToolProvider {
  const run = async (args: string[], options?: VegaCommandOptions) =>
    await commands.run(args, options);
  return {
    isAvailable: async () => Boolean(await commands.resolveExecutable()),
    version: async (options) => await run(['--version'], options),
    listDevices: async (options) => await run(['device', 'list'], options),
    checkConnected: async (deviceId, options) =>
      await run(['device', 'is-connected', '--device', deviceId], options),
    launchApp: async (deviceId, appName, options) =>
      await run(['device', 'launch-app', '--device', deviceId, '--appName', appName], options),
    terminateApp: async (deviceId, appName, options) =>
      await run(['device', 'terminate-app', '--device', deviceId, '--appName', appName], options),
    pressRemote: async (deviceId, key, durationMs, options) => {
      const sentAt = Date.now();
      const result = await deviceShell.run(
        deviceId,
        `inputd-cli button_press ${key} --holdDuration ${holdFor(key, durationMs)}`,
        options,
      );
      if (key === 'KEY_ENTER') noteSelectPressed(deviceId, { sentAt, releasedAt: Date.now() });
      return result;
    },
    pressDelete: async (deviceId, repeat, options) =>
      await deviceShell.run(
        deviceId,
        `for i in $(seq 1 ${repeat}); do inputd-cli button_press KEY_DELETE; done`,
        options,
      ),
    callToolkit: async (deviceId, request, options) =>
      await deviceShell.run(
        deviceId,
        `curl -s -m ${TOOLKIT_TIMEOUT_SECONDS} -X POST ${TOOLKIT_URL} -d ${quoteForDeviceShell(request)}`,
        options,
      ),
    requireTextRoute: async (deviceId, options) =>
      await deviceShell.requireTextRoute(deviceId, options),
    sendText: async (deviceId, text, { holdShift, intervalMs }, options) =>
      await deviceShell.run(
        deviceId,
        [
          'inputd-cli send_text',
          quoteForDeviceShell(text),
          ...(holdShift ? ['--holdShift'] : []),
          ...(intervalMs === undefined ? [] : ['--interval', String(intervalMs)]),
        ].join(' '),
        { ...options, carriesText: true },
      ),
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
    requireTextRoute: refuse,
    sendText: refuse,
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
