import { isDeepLinkTarget } from '@agent-device/contracts/command';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import { createUnsupportedInteractor } from '@agent-device/contracts/unsupported-interactor';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { stampSnapshotIdentity } from '@agent-device/contracts/snapshot-producers';
import type { ThirdPartySnapshotProducer } from '@agent-device/contracts/snapshot-producers';
import { closeVegaApp, openVegaApp, openVegaDevice } from './app-lifecycle.ts';
import { snapshotVega } from './snapshot.ts';
import { closeVegaKeyboard, fillVegaPoint, tapVegaPoint, typeVegaText } from './text-input.ts';
import { pressVegaTvRemote } from './input-actions.ts';

type VegaOpenOptions = Parameters<Interactor['open']>[1];

const UNSUPPORTED_VEGA_OPEN_VARIANTS = [
  {
    matches: (app: string, options: VegaOpenOptions) =>
      isDeepLinkTarget(app) || Boolean(options?.url),
    message: 'Vega open does not support URLs or deep links.',
    hint: 'Use open <component-id> with an installed Vega app component ID.',
  },
  {
    matches: (_app: string, options: VegaOpenOptions) => Boolean(options?.activity),
    message: 'Vega open does not support Android activity selection.',
    hint: 'Remove --activity and use the Vega component ID as the open target.',
  },
  {
    matches: (_app: string, options: VegaOpenOptions) => Boolean(options?.launchConsole),
    message: 'Vega open does not support launch-console output.',
    hint: 'Remove --launch-console and open the Vega component ID directly.',
  },
  {
    matches: (_app: string, options: VegaOpenOptions) => Boolean(options?.terminateRunningApp),
    message: 'Vega open does not support terminating the running app before launch.',
    hint: 'Close the Vega component explicitly before opening it again.',
  },
  {
    matches: (_app: string, options: VegaOpenOptions) => Boolean(options?.launchArgs?.length),
    message: 'Vega open does not support launch arguments.',
    hint: 'Remove --launch-arg values and open the Vega component ID directly.',
  },
] as const;

const VEGA_SNAPSHOT_PRODUCER = 'vega-automation-toolkit' as ThirdPartySnapshotProducer;

export function createVegaInteractor(device: DeviceInfo, runnerContext: RunnerContext): Interactor {
  const { signal } = runnerContext;
  return {
    ...createUnsupportedInteractor('Vega OS'),
    open: async (app, options) => {
      assertVegaOpenSupported(app, options);
      await openVegaApp(device, app);
    },
    openDevice: () => openVegaDevice(device),
    close: (app) => closeVegaApp(device, app),
    tap: (x, y) => tapVegaPoint(device, { x, y }, signal),
    type: (text, delayMs) => typeVegaText(device, text, delayMs ?? 0, signal),
    fill: (x, y, text, delayMs, options) =>
      fillVegaPoint(device, { x, y }, text, delayMs ?? 0, options?.target, signal),
    keyboardDismiss: async () => {
      const dismissed = await closeVegaKeyboard(device, signal);
      return { kind: 'vega-back', wasVisible: dismissed, dismissed };
    },
    snapshot: async (options) =>
      // why: the toolkit tree reaches the daemon unscoped, which is what the `linux-atspi` channel expects
      stampSnapshotIdentity(await snapshotVega(device, options), {
        backend: 'linux-atspi',
        producer: VEGA_SNAPSHOT_PRODUCER,
      }),
    back: () => pressVegaTvRemote(device, 'back', undefined, signal),
    home: () => pressVegaTvRemote(device, 'home', undefined, signal),
    tvRemote: (button, durationMs) => pressVegaTvRemote(device, button, durationMs, signal),
  };
}

function assertVegaOpenSupported(app: string, options?: VegaOpenOptions): void {
  const unsupportedVariant = UNSUPPORTED_VEGA_OPEN_VARIANTS.find(({ matches }) =>
    matches(app, options),
  );
  if (unsupportedVariant) {
    throw new AppError('UNSUPPORTED_OPERATION', unsupportedVariant.message, {
      hint: unsupportedVariant.hint,
    });
  }
}
