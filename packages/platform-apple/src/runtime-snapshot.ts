import {
  type CaptureSnapshotInput,
  type SnapshotResult,
  bindLocalSnapshotInteractor,
  captureSnapshotSignal,
  foregroundOwnerUnprovenError,
} from '@agent-device/contracts/snapshot-runtime';
import type {
  FindTextInput,
  FindTextResult,
} from '@agent-device/contracts/selector-observation-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
} from '@agent-device/contracts/platform-runtime-operations';
import {
  macOsHelperSurface,
  macOsSurfaceBackend,
  type MacOsAppBackend,
  type SessionSurface,
} from '@agent-device/contracts/session';
import { isIosFamily, isMacOs, type DeviceInfo } from '@agent-device/kernel/device';
import {
  SPRINGBOARD_BUNDLE_ID,
  isNativeOnlyIosSimulator,
  nativeOnlySnapshotRefusal,
} from './simulator-native-only.ts';
import { hasSimulatorBridge } from './snapshot-observability.ts';
import type { AppleSnapshotRoute } from './snapshot-route.ts';

/** A request binding, with the macOS app backend the owner resolved for the daemon. */
type AppleSnapshotRequest = Readonly<{
  device: DeviceInfo;
  signal: AbortSignal;
  appBackend: MacOsAppBackend;
}>;

function isPressCapture(input: CaptureSnapshotInput) {
  const { options } = input;
  return (
    input.forPress &&
    options &&
    !options.raw &&
    !options.scope &&
    options.depth === undefined &&
    !options.customActions &&
    !options.preferredBackend &&
    !options.transient &&
    options.acquisitionIntent !== 'surface-observation'
  );
}

/** Apple-owned selection between app snapshots and explicit macOS surface snapshots. */
export function bindAppleSnapshotRuntime(
  host: PlatformRuntimeHost,
  request: AppleSnapshotRequest,
  route?: AppleSnapshotRoute,
  pressCapture?: (
    input: CaptureSnapshotInput,
    app: string,
    signal: AbortSignal,
  ) => Promise<SnapshotResult>,
): SnapshotRuntimeOperation {
  const appSnapshot = bindLocalSnapshotInteractor({
    device: request.device,
    signal: request.signal,
    resolveInteractor: host.localInteractors.resolve,
  });
  const nativeOnly = isNativeOnlyIosSimulator(request.device);
  // Only the routed bridge proves the foreground owner; the runner, observe-only and macOS readers
  // do not, so an owner capture never reaches them. It picks the app itself, so it names none.
  const captureForegroundOwner = async (input: CaptureSnapshotInput) => {
    if (!route) throw foregroundOwnerUnprovenError('no-bridge-route');
    if (input.options?.appBundleId !== undefined) {
      throw foregroundOwnerUnprovenError('attach-with-named-app');
    }
    const signal = captureSnapshotSignal(request.signal, input);
    return await route.captureForegroundOwner(request.device, input, signal);
  };
  const captureSpringBoard = async (input: CaptureSnapshotInput) => {
    if (!nativeOnly) return await appSnapshot.captureSnapshot(input);
    if (!route) throw nativeOnlySnapshotRefusal({ code: 'springboard-surface' });
    const systemInput = {
      ...input,
      options: {
        ...input.options,
        surface: 'springboard' as const,
        appBundleId: SPRINGBOARD_BUNDLE_ID,
      },
    };
    const signal = captureSnapshotSignal(request.signal, input);
    if (input.forPress) {
      if (!pressCapture || !isPressCapture(systemInput))
        throw nativeOnlySnapshotRefusal({ code: 'springboard-surface' });
      return pressCapture(systemInput, SPRINGBOARD_BUNDLE_ID, signal);
    }
    return route.capture(request.device, systemInput, signal, async (_input, cause) => {
      throw nativeOnlySnapshotRefusal(cause);
    });
  };
  const captureRoutedApp = async (input: CaptureSnapshotInput) => {
    if (!route) return await appSnapshot.captureSnapshot(input);
    const signal = captureSnapshotSignal(request.signal, input);
    if (nativeOnly && pressCapture && input.options?.appBundleId && isPressCapture(input)) {
      if (input.firstScreenBaseline && !input.options.foregroundOwnerProof) {
        const sample = await route.takeLaunchBaseline?.(
          request.device,
          input.options.appBundleId,
          signal,
        );
        if (sample) return host.snapshot.presentIosAcquisition(sample, input.options);
      }
      return pressCapture(input, input.options.appBundleId, signal);
    }
    return await route.capture(request.device, input, signal, async (fallbackInput, cause) => {
      if (nativeOnly) throw nativeOnlySnapshotRefusal(cause);
      return await appSnapshot.captureSnapshot(fallbackInput);
    });
  };

  const captureSnapshot = async (input: CaptureSnapshotInput) => {
    if (input.options?.attachForegroundOwner === true) return await captureForegroundOwner(input);
    if (input.options?.observeOnly === true) {
      if (nativeOnly) throw nativeOnlySnapshotRefusal({ code: 'observe-only' });
      return await appSnapshot.captureSnapshot(input);
    }
    if (
      isIosFamily(request.device) &&
      (input.options?.surface ?? input.execution?.surface) === 'springboard'
    ) {
      return await captureSpringBoard(input);
    }
    const helperSurface = isMacOs(request.device)
      ? macOsHelperSurface(input.options?.surface, request.appBackend)
      : undefined;
    if (helperSurface) {
      // The routed surface travels explicitly: an app session reaches the helper only here.
      return await host.snapshot.captureSurface(
        request.device,
        { ...input.options, surface: helperSurface },
        captureSnapshotSignal(request.signal, input),
      );
    }
    return await captureRoutedApp(input);
  };
  return Object.freeze({
    captureSnapshot,
    captureSnapshotWithCustomActions: captureSnapshot,
    captureSnapshotWithoutActiveApp: captureSnapshot,
  });
}

type SnapshotRuntimeOperation = Pick<
  PlatformRuntimeOperations,
  'captureSnapshot' | 'captureSnapshotWithCustomActions' | 'captureSnapshotWithoutActiveApp'
>;

/**
 * The runner's native text reading. Every condition under which Apple cannot answer lives here
 * rather than in the daemon, which is the point of the migration: no caller inspects the family,
 * the surface, or the session to decide whether to consult it.
 *
 * - No tracked app bundle id: the runner query is scoped to an application, so there is nothing
 *   to ask about.
 * - macOS on a helper-routed surface: the runner reads the *application*, so a positive
 *   answer would describe the wrong surface. Reporting `false` sends the poll to the desktop
 *   surface capture, which is the reading that matches the request.
 *
 * - Local Simulator without a live runner: the runner's answer would cost its startup, which an
 *   observation never needs while the canonical tree comes from the host AX bridge. A runner that
 *   is already alive keeps answering.
 *
 * These admission refusals report `found: false`. Native execution can fail; the shared wait
 * observation boundary defers those failures to canonical capture (ADR 0019 section 2).
 */
export function bindAppleFindTextRuntime(
  host: {
    appleApplications: Pick<PlatformRuntimeHost['appleApplications'], 'hasLiveRunnerSession'>;
    localInteractors: Pick<PlatformRuntimeHost['localInteractors'], 'resolve'>;
  },
  request: AppleSnapshotRequest,
): Pick<PlatformRuntimeOperations, 'findText'> {
  return Object.freeze({
    findText: async (input: FindTextInput): Promise<FindTextResult> => {
      const admitted = await admitAppleNativeFind(host, request, input);
      if (!admitted) return { found: false };
      const interactor = await host.localInteractors.resolve(request.device, {
        ...input.execution,
        ...admitted,
      });
      if (!interactor.findText) return { found: false };
      return await interactor.findText(input.text, admitted);
    },
  });
}

type AdmittedAppleNativeFind = Readonly<{ appBundleId: string; signal: AbortSignal }>;

/**
 * Native text observation admission (conditions listed on `bindAppleFindTextRuntime`).
 * `undefined` means "not proven here"; an admitted find carries the app scope and the composed
 * request/poll signal the runner call needs.
 */
async function admitAppleNativeFind(
  host: {
    appleApplications: Pick<PlatformRuntimeHost['appleApplications'], 'hasLiveRunnerSession'>;
  },
  request: AppleSnapshotRequest,
  input: Readonly<{
    options?: Readonly<{ appBundleId?: string; surface?: SessionSurface }>;
    execution?: Readonly<{ requestId?: string }>;
    signal?: AbortSignal;
  }>,
): Promise<AdmittedAppleNativeFind | undefined> {
  const appBundleId = input.options?.appBundleId;
  if (appBundleId === undefined) return undefined;
  if (
    isMacOs(request.device) &&
    macOsSurfaceBackend(input.options?.surface, request.appBackend) === 'macos-helper'
  ) {
    return undefined;
  }
  const signal = input.signal ? AbortSignal.any([request.signal, input.signal]) : request.signal;
  signal.throwIfAborted();
  if (!(await runnerCanAnswerNow(host, request.device, input.execution))) return undefined;
  return { appBundleId, signal };
}

/**
 * Whether the runner can answer a native find without a startup wait. Without the Simulator
 * bridge the runner is the only reader, so it always answers; with it, only a ready session does
 * (see the find-runtime doc above).
 */
async function runnerCanAnswerNow(
  host: {
    appleApplications: Pick<PlatformRuntimeHost['appleApplications'], 'hasLiveRunnerSession'>;
  },
  device: DeviceInfo,
  execution: Readonly<{ requestId?: string }> | undefined,
): Promise<boolean> {
  if (!hasSimulatorBridge(device)) return true;
  return await host.appleApplications.hasLiveRunnerSession(device, execution ?? {});
}
