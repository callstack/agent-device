import type {
  ApplicationLifecycleRuntimeOperations,
  CloseApplicationInput,
  OpenApplicationInput,
  OpenTargetResolutionInput,
} from '@agent-device/contracts/application-lifecycle-runtime';
import {
  bindDirectApplicationLifecycle,
  bindProviderApplicationLifecycleInteractor,
} from '@agent-device/contracts/application-lifecycle-interaction';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import type { ProviderPortReverseOptions } from '@agent-device/contracts/device';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import type { LimrunRuntimeSession } from './lease-ownership.ts';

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
  const resolve = params.resolveAppReference ?? ((app: string) => app);
  const session = params.session;
  const android =
    session?.platform === 'android'
      ? session.dependencies.android.bindRuntimeHints?.(session.device, session.adbProvider)
      : undefined;
  return Object.freeze({
    ...lifecycle,
    resolveOpenTarget: async (input) =>
      await lifecycle.resolveOpenTarget(resolveOpenTargetInput(input, resolve)),
    applyRuntimeHints: android?.applyRuntimeHints ?? lifecycle.applyRuntimeHints,
    clearRuntimeHints: android?.clearRuntimeHints ?? lifecycle.clearRuntimeHints,
    openApplication: async (input) => {
      let launch = resolveOpenApplicationInput(input, resolve);
      if (input.metroForward) {
        if (session?.platform === 'ios') await startIosMetro(session, input.metroForward);
        else if (android) launch = await android.prepare(launch);
        else
          throw new AppError(
            'UNSUPPORTED_OPERATION',
            'Local Metro requires a live Limrun session with forwarding support.',
          );
      }
      return await lifecycle.openApplication(launch);
    },
    closeApplication: async (input) =>
      await lifecycle.closeApplication(resolveCloseApplicationInput(input, resolve)),
  });
}

export async function startIosMetro(
  session: Pick<import('./ios.ts').LimrunIosSession, 'client' | 'closeMetroTunnel'>,
  request: NonNullable<OpenApplicationInput['metroForward']>,
): Promise<void> {
  await request.start(async () => {
    const selector = `localhost:${request.port}`;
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
      const binds = tunnel.selectors.flatMap((report) => report.binds ?? []);
      if (binds.length && !binds.some((bind) => bind.status === 'ok')) {
        throw new AppError('COMMAND_FAILED', `Limrun could not bind ${selector} for Metro.`, {
          binds,
        });
      }
      return async () => close();
    } catch (error) {
      close();
      throw error;
    }
  });
}

function resolveOpenTargetInput(
  input: OpenTargetResolutionInput,
  resolve: (app: string) => string,
): OpenTargetResolutionInput {
  return input.target === undefined ? input : { ...input, target: resolve(input.target) };
}

function resolveOpenApplicationInput(
  input: OpenApplicationInput,
  resolve: (app: string) => string,
): OpenApplicationInput {
  return {
    ...input,
    target: resolveOptionalApp(input.target, resolve),
    positionals: resolveFirstApp(input.positionals, resolve),
    appBundleId: resolveOptionalApp(input.appBundleId, resolve),
  };
}

function resolveCloseApplicationInput(
  input: CloseApplicationInput,
  resolve: (app: string) => string,
): CloseApplicationInput {
  return {
    ...input,
    positionals: resolveFirstApp(input.positionals, resolve),
    appBundleId: resolveOptionalApp(input.appBundleId, resolve),
  };
}

function resolveFirstApp(
  positionals: readonly string[],
  resolve: (app: string) => string,
): readonly string[] {
  const app = positionals[0];
  return app === undefined ? positionals : [resolve(app), ...positionals.slice(1)];
}

function resolveOptionalApp(
  app: string | undefined,
  resolve: (app: string) => string,
): string | undefined {
  return app === undefined ? undefined : resolve(app);
}
