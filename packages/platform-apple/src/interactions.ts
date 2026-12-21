import type { AppStateRuntimeResult } from '@agent-device/contracts/app-state-runtime';
import { singlePointerPlanEndpoints } from '@agent-device/gestures/gesture-plan';
import type { GesturePlan, GestureViewportScope } from '@agent-device/contracts/gesture-plan-types';
import {
  type CoordinateTapTextInputEvidence,
  type Interactor,
  type PressPointOptions,
  type RunnerCallOptions,
  type RunnerContext,
  TEXT_ENTRY_ROUTES,
  type TextEntryRoute,
  type TypeTextBackendResult,
} from '@agent-device/contracts/interactor-types';
import {
  isIosNonAppSurface,
  macOsHelperSurface,
  type MacOsHelperSurface,
  type SessionSurface,
} from '@agent-device/contracts/session';
import type { EnvMap } from '@agent-device/kernel/source-value';
import {
  SCROLL_DURATION_MAX_MS,
  normalizeScrollDurationMs,
} from '@agent-device/contracts/scroll-command';
import {
  type ScrollDirection,
  assertScrollGestureInput,
  normalizeAppleScrollResult,
  normalizeAppleScrollResultWithResolvedFrame,
  scrollRunnerFields,
} from '@agent-device/contracts/scroll-gesture';
import { assertAppleMultiTouchSupported } from './multitouch-support.ts';
import { appleSplitViewRunnerPlan, requireAppleSplitViewPanel } from './foldable/split-view.ts';
import {
  isIosFamily,
  isMacOs,
  isTvOsDevice,
  runnerSynthesizesTap,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import { isAppleApplicationState } from '@agent-device/kernel/snapshot';
import { AppError } from '@agent-device/kernel/errors';
import { runAppleRunnerCommand, runApplePressSeries } from './core/runner-client.ts';
import {
  buildRunnerSequenceCommand,
  parseRunnerSequenceResult,
  type RunnerCommand,
  type RunnerSurface,
} from '@agent-device/apple-runner';
import {
  materializeIosScrollOptions,
  withAppleScrollKeyboardOcclusion,
  type AppleScrollOptions,
} from './core/scroll.ts';
import { macOsDesktop } from './core/macos-desktop.ts';
import { macOsRunner } from './core/macos-runner.ts';
import { appleRemotePressCommand } from './os/tvos/remote.ts';

type RunAppleRunnerCommand = typeof runAppleRunnerCommand;
type RunnerOpts = RunnerCallOptions;

type IosRunnerOverrides = Pick<
  Interactor,
  | 'tap'
  | 'pressPoint'
  | 'tapElementSelector'
  | 'doubleTap'
  | 'longPress'
  | 'appState'
  | 'focus'
  | 'type'
  | 'fill'
  | 'scroll'
  | 'performGesture'
  | 'gestureViewport'
>;

export function iosRunnerOverrides(
  device: DeviceInfo,
  ctx: RunnerContext,
  env: Readonly<EnvMap>,
): {
  overrides: IosRunnerOverrides;
  runnerOpts: RunnerOpts;
} {
  const runnerOpts = {
    signal: ctx.signal,
    verbose: ctx.verbose,
    logPath: ctx.logPath,
    traceLogPath: ctx.traceLogPath,
    requestId: ctx.requestId,
    iosXctestrunFile: ctx.iosXctestrunFile,
    iosXctestDerivedDataPath: ctx.iosXctestDerivedDataPath,
    iosXctestEnvDir: ctx.iosXctestEnvDir,
    runnerLeaseContext: ctx.runnerLeaseContext,
  };
  const target = (surface: SessionSurface | undefined = ctx.surface) => ({
    appBundleId: ctx.appBundleId,
    ...iosSurfaceField(device, surface),
  });
  return {
    runnerOpts,
    overrides: {
      tap: async (x, y) => {
        return await runAppleRunnerCommand(device, iosTapCommand(device, ctx, x, y), runnerOpts);
      },
      pressPoint: async (point, options) =>
        await runApplePressPoint(device, ctx, runnerOpts, point, options, env),
      tapElementSelector: async (selector) => {
        return await runAppleRunnerCommand(
          device,
          {
            command: 'tap',
            selectorKey: selector.key,
            selectorValue: selector.value,
            allowNonHittableCoordinateFallback: selector.allowNonHittableCoordinateFallback,
            ...(selector.expectedPoint
              ? { x: selector.expectedPoint.x, y: selector.expectedPoint.y }
              : {}),
            ...(runnerSynthesizesTap(device) ? { synthesized: true } : {}),
            ...target(),
          },
          runnerOpts,
        );
      },
      doubleTap: async (x, y) => {
        // One-step `sequence` replaced the retired `tapSeries` double-tap vehicle; parsing the
        // result surfaces a failed step as an AppError instead of an ok-shaped payload.
        const runnerResult = await runAppleRunnerCommand(
          device,
          buildRunnerSequenceCommand(
            [{ kind: 'doubleTap', x, y }],
            ctx.appBundleId,
            iosRunnerSurface(device, ctx.surface),
          ),
          runnerOpts,
        );
        parseRunnerSequenceResult(runnerResult);
        return runnerResult;
      },
      appState: async () =>
        readAppStateResult(
          await runAppleRunnerCommand(
            device,
            { command: 'appState', appBundleId: ctx.appBundleId },
            runnerOpts,
          ),
        ),
      longPress: async (x, y, durationMs) => {
        return await runAppleRunnerCommand(
          device,
          { command: 'longPress', x, y, durationMs, ...target() },
          runnerOpts,
        );
      },
      focus: async (x, y) => {
        return await runAppleRunnerCommand(device, iosTapCommand(device, ctx, x, y), runnerOpts);
      },
      type: async (text, delayMs) => {
        return readTypeTextBackendResult(
          await runAppleRunnerCommand(
            device,
            {
              command: 'type',
              text,
              delayMs,
              textEntryMode: text === '\n' ? undefined : 'append',
              ...target(),
            },
            runnerOpts,
          ),
        );
      },
      fill: async (x, y, text, delayMs, options) => {
        return await runAppleRunnerCommand(
          device,
          {
            command: 'type',
            x,
            y,
            text,
            delayMs,
            textEntryMode: 'replace',
            ...(options?.allowNonHittableCoordinateFallback
              ? { allowNonHittableCoordinateFallback: true }
              : {}),
            ...target(),
          },
          runnerOpts,
        );
      },
      scroll: async (direction, options) => {
        return await runAppleScroll(
          runAppleRunnerCommand,
          device,
          ctx,
          runnerOpts,
          direction,
          options,
        );
      },
      performGesture: async (plan) => await performGestureApple(device, ctx, runnerOpts, plan),
      gestureViewport: async (scope) => {
        if (scope === 'display') await requireAppleSplitViewPanel(device, runnerOpts.signal);
        const result = await runAppleRunnerCommand(
          device,
          appleGestureViewportCommand(device, ctx.appBundleId, ctx.surface, scope),
          runnerOpts,
        );
        return readGestureViewport(result);
      },
    },
  };
}

async function runApplePressPoint(
  device: DeviceInfo,
  context: RunnerContext,
  runnerOpts: RunnerOpts,
  point: { x: number; y: number },
  options: PressPointOptions,
  env: Readonly<EnvMap>,
): Promise<Record<string, unknown>> {
  // The runner owner's routing: an app session reaches here only on the XCTest backend.
  const helper = isMacOs(device) ? macOsHelperSurface(options.surface, 'xctest') : undefined;
  if (helper) {
    return await runMacOsSurfacePress(context, point, options, helper, env);
  }
  if (options.button !== 'primary') {
    return await runAppleAlternateClick(device, context, runnerOpts, point, options.button);
  }
  if (options.count === 1) {
    return await runSingleApplePress(device, context, runnerOpts, point, options);
  }
  return await runApplePressSeries(
    device,
    point,
    { ...options, surface: options.surface ?? context.surface },
    context.appBundleId,
    async (command) => await runAppleRunnerCommand(device, command, runnerOpts),
  );
}

async function runMacOsSurfacePress(
  context: RunnerContext,
  point: { x: number; y: number },
  options: PressPointOptions,
  surface: MacOsHelperSurface,
  env: Readonly<EnvMap>,
): Promise<Record<string, unknown>> {
  if (options.button !== 'primary') {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      `${options.button} click is not supported on macOS ${surface} sessions.`,
    );
  }
  // `count` is independent presses and `doubleTap` raises the click state inside each one,
  // the same reading every other platform gives the two flags.
  const posted = await macOsDesktop().press(point.x, point.y, {
    bundleId: context.appBundleId,
    surface,
    holdMs: options.holdMs,
    clicks: options.count,
    doubleClick: options.doubleTap,
    intervalMs: options.intervalMs,
    signal: context.signal,
    env,
  });
  // A hold shorter than what macOS delivers is raised before it is posted, so the
  // response carries the hold the helper actually used rather than the request.
  return posted.holdMs === undefined ? {} : { holdMs: posted.holdMs };
}

async function runAppleAlternateClick(
  device: DeviceInfo,
  context: RunnerContext,
  runnerOpts: RunnerOpts,
  point: { x: number; y: number },
  button: 'secondary' | 'middle',
) {
  if (isMacOs(device)) {
    // The installed macOS leaf maps the click to the runner's `mouseClick` wire case.
    return await macOsDesktop().alternateClick(
      macOsRunner(device),
      context,
      runnerOpts,
      point,
      button,
    );
  }
  return await runAppleRunnerCommand(
    device,
    {
      command: 'mouseClick',
      x: point.x,
      y: point.y,
      button,
      appBundleId: context.appBundleId,
    },
    runnerOpts,
  );
}

async function runSingleApplePress(
  device: DeviceInfo,
  context: RunnerContext,
  runnerOpts: RunnerOpts,
  point: { x: number; y: number },
  options: PressPointOptions,
) {
  const surface = options.surface ?? context.surface;
  if (options.doubleTap) {
    const result = await runAppleRunnerCommand(
      device,
      buildRunnerSequenceCommand(
        [{ kind: 'doubleTap', x: point.x, y: point.y }],
        context.appBundleId,
        iosRunnerSurface(device, surface),
      ),
      runnerOpts,
    );
    parseRunnerSequenceResult(result);
    return result;
  }
  if (options.holdMs > 0) {
    return await runAppleRunnerCommand(
      device,
      {
        command: 'longPress',
        x: point.x,
        y: point.y,
        durationMs: options.holdMs,
        appBundleId: context.appBundleId,
        ...iosSurfaceField(device, surface),
      },
      runnerOpts,
    );
  }
  return await runAppleRunnerCommand(
    device,
    iosTapCommand(
      device,
      context,
      point.x,
      point.y,
      options.coordinateTapTextInputEvidence,
      surface,
    ),
    runnerOpts,
  );
}

/**
 * The runner wire payload is untrusted JSON; this is the one place a `type`
 * response becomes the typed {@link TypeTextBackendResult} its only consumer
 * (the bound type-text runtime operation) reads.
 */
function readTypeTextBackendResult(result: Record<string, unknown>): TypeTextBackendResult {
  const route = result.textEntryRoute;
  return isTextEntryRoute(route) ? { textEntryRoute: route } : {};
}

/** The runner's `appState` payload is untrusted JSON; only a declared state name passes. */
function readAppStateResult(result: Record<string, unknown>): AppStateRuntimeResult {
  const state = result.applicationState;
  return isAppleApplicationState(state) ? { applicationState: state } : {};
}

function isTextEntryRoute(value: unknown): value is TextEntryRoute {
  return typeof value === 'string' && (TEXT_ENTRY_ROUTES as readonly string[]).includes(value);
}

function readGestureViewport(result: Record<string, unknown>) {
  const x = finiteNumber(result.x);
  const y = finiteNumber(result.y);
  const width = finiteNumber(result.x2);
  const height = finiteNumber(result.y2);
  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    width <= 0 ||
    height <= 0
  ) {
    throw new AppError('COMMAND_FAILED', 'Apple runner returned an invalid gesture viewport');
  }
  return { x, y, width, height };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * The bound app's window frame in the runner's interface-screen space. The runner's
 * `includesKeyboard` flag selects the bare `windowOnScreen` frame (`true`) over the frame the
 * visible keyboard would shorten (`false`), so this read measures the window even with the
 * keyboard up: the keyboard is a separate overlay and never extends the window's own frame.
 */
async function readAppGestureWindowFrame(
  device: DeviceInfo,
  ctx: RunnerContext,
  runnerOpts: RunnerOpts,
) {
  const result = await runAppleRunnerCommand(
    device,
    appleGestureViewportCommand(device, ctx.appBundleId, ctx.surface, 'including-keyboard'),
    runnerOpts,
  );
  return readGestureViewport(result);
}

/**
 * The one `gestureViewport` wire shape: the app window for `including-keyboard` and no scope, the
 * lit panel's surface for `display`.
 */
function appleGestureViewportCommand(
  device: DeviceInfo,
  appBundleId: string | undefined,
  surface: SessionSurface | undefined,
  scope: GestureViewportScope | undefined,
): RunnerCommand {
  return {
    command: 'gestureViewport',
    appBundleId,
    ...iosSurfaceField(device, surface),
    ...(scope === 'including-keyboard' ? { includesKeyboard: true } : {}),
    ...(scope === 'display' ? { displayViewport: true } : {}),
  };
}

/** Executes the portable pointer plan without regenerating platform geometry. */
export async function performGestureApple(
  device: DeviceInfo,
  ctx: RunnerContext,
  runnerOpts: RunnerOpts,
  requestedPlan: GesturePlan,
): Promise<Record<string, unknown>> {
  const plan = await appleSplitViewRunnerPlan(device, requestedPlan, runnerOpts.signal, () =>
    readAppGestureWindowFrame(device, ctx, runnerOpts),
  );
  if (plan.topology !== 'single') assertAppleMultiTouchSupported(device, plan.intent);
  if (plan.topology === 'single' && isMacOs(device)) {
    const { start: first, end: last } = singlePointerPlanEndpoints(plan);
    return await runAppleRunnerCommand(
      device,
      {
        command: 'drag',
        x: first.x,
        y: first.y,
        x2: last.x,
        y2: last.y,
        durationMs: plan.durationMs,
        appBundleId: ctx.appBundleId,
      },
      runnerOpts,
    );
  }
  if (plan.topology === 'single' && isTvOsDevice(device)) {
    const { start: first, end: last } = singlePointerPlanEndpoints(plan);
    return await runAppleRunnerCommand(
      device,
      { command: 'swipe', direction: dominantDirection(first, last), appBundleId: ctx.appBundleId },
      runnerOpts,
    );
  }
  return await runAppleRunnerCommand(
    device,
    {
      command: 'gesture',
      gesturePlan: plan,
      appBundleId: ctx.appBundleId,
      ...iosSurfaceField(device, ctx.surface),
    },
    runnerOpts,
  );
}

function dominantDirection(from: { x: number; y: number }, to: { x: number; y: number }) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? ('right' as const) : ('left' as const);
  return dy >= 0 ? ('down' as const) : ('up' as const);
}

function iosRunnerSurface(
  device: DeviceInfo,
  surface: SessionSurface | undefined,
): RunnerSurface | undefined {
  return isIosFamily(device) && isIosNonAppSurface(surface) ? surface : undefined;
}

export function iosSurfaceField(
  device: DeviceInfo,
  surface: SessionSurface | undefined,
): { surface: RunnerSurface } | Record<string, never> {
  const resolved = iosRunnerSurface(device, surface);
  return resolved ? { surface: resolved } : {};
}

function iosTapCommand(
  device: DeviceInfo,
  ctx: RunnerContext,
  x: number,
  y: number,
  coordinateTapTextInputEvidence?: CoordinateTapTextInputEvidence,
  surface?: SessionSurface,
): RunnerCommand {
  return {
    command: 'tap',
    x,
    y,
    ...(runnerSynthesizesTap(device) && coordinateTapTextInputEvidence
      ? { coordinateTapTextInputEvidence }
      : {}),
    ...(runnerSynthesizesTap(device) ? { synthesized: true } : {}),
    appBundleId: ctx.appBundleId,
    ...iosSurfaceField(device, surface ?? ctx.surface),
  };
}

async function runAppleScroll(
  runRunnerCommand: RunAppleRunnerCommand,
  device: DeviceInfo,
  ctx: RunnerContext,
  runnerOpts: RunnerOpts,
  direction: ScrollDirection,
  options?: AppleScrollOptions,
): Promise<Record<string, unknown>> {
  normalizeScrollDurationMs(options?.durationMs, {
    invalidMessage: `scroll durationMs must be a non-negative integer at most ${SCROLL_DURATION_MAX_MS}`,
  });

  if (isTvOsDevice(device)) {
    const runnerResult = await runRunnerCommand(
      device,
      appleRemotePressCommand(direction, ctx.appBundleId, options?.durationMs),
      runnerOpts,
    );
    return normalizeAppleScrollResult(runnerResult, {
      amount: options?.amount,
      durationMs: options?.durationMs,
    });
  }

  // Validate amount/pixels up front so bad inputs throw INVALID_ARGS before any runner command
  // is sent (previously validation ran between the frame request and the drag, so a bad amount
  // could cost one runner request first).
  assertScrollGestureInput(options ?? {});

  if (isMacOs(device)) {
    return await macOsDesktop().desktopScroll(
      macOsRunner(device, runRunnerCommand),
      ctx,
      runnerOpts,
      direction,
      options,
    );
  }

  const iosOptions = materializeIosScrollOptions(options);

  // Single fused lifecycle command: the runner resolves the interaction frame and runs the drag.
  // The runner is also the only party holding the live keyboard frame, so a surface it refuses to
  // swipe under the keys arrives here as its typed runner code and leaves as a typed reason (#2500).
  let runnerResult: Record<string, unknown>;
  try {
    runnerResult = await runRunnerCommand(
      device,
      {
        command: 'scroll',
        direction,
        ...scrollRunnerFields(iosOptions),
        ...(iosOptions.containerRect && { scrollContainerRect: iosOptions.containerRect }),
        ...(iosOptions.startOccluders && { scrollStartOccluders: iosOptions.startOccluders }),
        appBundleId: ctx.appBundleId,
        ...iosSurfaceField(device, ctx.surface),
      },
      runnerOpts,
    );
  } catch (error) {
    throw withAppleScrollKeyboardOcclusion(error);
  }

  return normalizeAppleScrollResultWithResolvedFrame(runnerResult, direction, iosOptions);
}
