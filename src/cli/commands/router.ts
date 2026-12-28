import { isClientBackedCliCommandName, type ClientBackedCliCommandName } from './client-backed.ts';
import type { ClientCommandHandlerMap, ClientCommandParams } from './router-types.ts';

export type { ClientCommandParams } from './router-types.ts';

// Some dedicated handlers pull in sizeable dependency subtrees (e.g.
// replay.ts -> the Maestro backend behind the #3377 registry, engine and all), so they're
// loaded lazily, on demand, the same way runGenericClientBackedCommand lazy-loads
// generic.ts below.
const dedicatedCliCommandHandlerLoaders = {
  connect: async () => (await import('./connection.ts')).connectCommand,
  disconnect: async () => (await import('./connection.ts')).disconnectCommand,
  connection: async () => (await import('./connection.ts')).connectionCommand,
  auth: async () => (await import('./auth.ts')).authCommand,
  plugins: async () => (await import('./plugins.ts')).pluginsCommand,
  daemon: async () => (await import('./daemon.ts')).daemonCommand,
  device: async () => (await import('./device.ts')).deviceCommand,
  proxy: async () => (await import('./proxy.ts')).proxyCommand,
  takeover: async () => (await import('./takeover.ts')).takeoverCommand,
  replay: async () => (await import('./replay.ts')).replayCommand,
  test: async () => (await import('./test.ts')).testCommand,
  screenshot: async () => (await import('./screenshot.ts')).screenshotCommand,
  diff: async () => (await import('./screenshot.ts')).diffCommand,
  record: async () => (await import('./recording.ts')).recordingCommand,
} satisfies ClientCommandHandlerMap;

function hasDedicatedHandler(
  command: string,
): command is keyof typeof dedicatedCliCommandHandlerLoaders {
  return Object.hasOwn(dedicatedCliCommandHandlerLoaders, command);
}

export async function tryRunClientBackedCommand(
  params: ClientCommandParams & { command: string },
): Promise<boolean> {
  const flags = { ...params.flags };
  if (hasDedicatedHandler(params.command)) {
    const dedicatedHandler = await dedicatedCliCommandHandlerLoaders[params.command]();
    const handled = await dedicatedHandler({ ...params, flags });
    if (handled) return true;
  }
  if (isClientBackedCliCommandName(params.command)) {
    return await runGenericClientBackedCommand({ ...params, command: params.command, flags });
  }
  return false;
}

async function runGenericClientBackedCommand(
  params: {
    command: ClientBackedCliCommandName;
  } & ClientCommandParams,
): Promise<boolean> {
  const { runGenericClientBackedCommand } = await import('./generic.ts');
  return await runGenericClientBackedCommand(params);
}
