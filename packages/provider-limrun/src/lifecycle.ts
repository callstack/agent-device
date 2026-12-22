import type { ApplicationLifecycleRuntimeOperations } from '@agent-device/contracts/application-lifecycle-runtime';
import {
  bindDirectApplicationLifecycle,
  bindProviderApplicationLifecycleInteractor,
} from '@agent-device/contracts/application-lifecycle-interaction';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import type { ProviderPortReverseOptions } from '@agent-device/contracts/device';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import type { LimrunRuntimeSession } from './lease-ownership.ts';
import type { LimrunIosSession } from './ios.ts';
import { unboundTunnelSelectors } from './tunnel-binds.ts';

type LimrunLifecycleParams = Readonly<{
  session?: LimrunRuntimeSession;
  device: DeviceInfo;
  signal: AbortSignal;
  getInteractor(device: DeviceInfo, runner?: RunnerContext): Interactor | undefined;
  configurePortReverse(
    options: ProviderPortReverseOptions,
  ): Promise<Record<string, unknown> | undefined>;
  resolveAppReference?(app: string): string;
}>;

/** Limrun owns its live-session lifecycle, relaunch, and exact port-reverse mechanics. */
export function bindLimrunApplicationLifecycle(
  params: LimrunLifecycleParams,
  appleLifecycle?: ApplicationLifecycleRuntimeOperations,
): ApplicationLifecycleRuntimeOperations {
  const lifecycle =
    appleLifecycle ??
    bindDirectApplicationLifecycle({
      owner: 'Limrun',
      openTargetIdentity: 'bundle-id',
      closeBeforeRelaunch: true,
      configureProviderPortReverse: async (input) => await params.configurePortReverse(input),
      binding: bindProviderApplicationLifecycleInteractor({
        device: params.device,
        signal: params.signal,
        resolveInteractor: (runner) => params.getInteractor(params.device, runner),
      }),
    });
  const resolve = (app?: string) =>
    app === undefined ? undefined : (params.resolveAppReference?.(app) ?? app);
  const resolveApp = (input: { positionals: readonly string[]; appBundleId?: string }) => {
    const [app, ...rest] = input.positionals;
    return {
      positionals:
        app === undefined ? input.positionals : [params.resolveAppReference?.(app) ?? app, ...rest],
      appBundleId: resolve(input.appBundleId),
    };
  };
  const session = params.session;
  const android =
    session?.platform === 'android'
      ? session.dependencies.android.bindRuntimeHints?.(session.device, session.adbProvider)
      : undefined;
  return Object.freeze({
    ...lifecycle,
    resolveOpenTarget: async (input) =>
      await lifecycle.resolveOpenTarget({ ...input, target: resolve(input.target) }),
    applyRuntimeHints: android?.applyRuntimeHints ?? lifecycle.applyRuntimeHints,
    clearRuntimeHints: android?.clearRuntimeHints ?? lifecycle.clearRuntimeHints,
    prepareApplicationOpen: async (input) => {
      await lifecycle.prepareApplicationOpen(input);
      if (session?.platform === 'ios')
        return { startMetroForward: (port: number) => startIosMetro(session, port) };
      if (android) return { startMetroForward: android.forward };
    },
    openApplication: async (input) => {
      const launch = { ...input, target: resolve(input.target), ...resolveApp(input) };
      return await lifecycle.openApplication(
        android && launch.runtimeHints ? await android.prepare(launch) : launch,
      );
    },
    closeApplication: async (input) =>
      await lifecycle.closeApplication({ ...input, ...resolveApp(input) }),
  });
}

async function startIosMetro(
  session: LimrunIosSession,
  port: number,
): Promise<() => Promise<void>> {
  const selector = `localhost:${port}`;
  if (session.closeMetroTunnel) {
    throw new AppError('COMMAND_FAILED', 'Another session already owns the Limrun Metro tunnel.');
  }
  let tunnel: Awaited<ReturnType<typeof session.client.startTunnel>> | undefined;
  const close = () => {
    if (session.closeMetroTunnel !== close) return;
    tunnel?.close();
    session.closeMetroTunnel = undefined;
  };
  session.closeMetroTunnel = close;
  try {
    tunnel = await session.client.startTunnel({
      selectors: [selector],
      inspection: { enabled: false },
    });
    if (session.closeMetroTunnel !== close) {
      tunnel.close();
      throw new AppError('SESSION_NOT_FOUND', 'The Limrun session ended while forwarding Metro.');
    }
    const unbound = unboundTunnelSelectors(tunnel.selectors);
    if (unbound.length > 0) {
      throw new AppError('COMMAND_FAILED', `Limrun could not bind ${selector} for Metro.`, {
        binds: unbound.flatMap((report) => report.binds ?? []),
      });
    }
    return async () => close();
  } catch (error) {
    close();
    throw error;
  }
}
