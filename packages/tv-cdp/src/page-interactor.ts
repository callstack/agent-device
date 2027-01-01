import { stampSnapshotIdentity } from '@agent-device/contracts/snapshot-producers';
import { writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import { shapeDesktopSurfaceSnapshot } from '@agent-device/capture-kit/snapshot-desktop-projection';
import {
  annotateSnapshotNodesCoveredByPolicy,
  isSnapshotNodeInteractionBlocked,
} from '@agent-device/capture-kit/snapshot-occlusion';
import type { Interactor } from '@agent-device/contracts/interactor-types';
import type { ScrollDirection } from '@agent-device/contracts/scroll-gesture';
import type { TvRemoteButton } from '@agent-device/contracts/tv-remote';
import { Deadline, pollUntilSettled } from '@agent-device/host-kit/retry';
import {
  AppError,
  createRequestCanceledError,
  discloseDispatchAfterSteps,
} from '@agent-device/kernel/errors';
import { snapshotCaptureScaleFrom, snapshotViewportSizeFrom } from '@agent-device/kernel/rect';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';

import { connectCdp, listTargets, withTunnelRemoval } from './cdp.ts';
import { keyEvents, supportedRemoteButtons, type KeyDefinition, type RemoteKeys } from './keys.ts';
import { createPageLog, type PageLog } from './page-log.ts';
import { SNAPSHOT_EXPRESSION, type SnapshotCapture } from './snapshot.ts';
import {
  runTvOperation,
  tvLeaseEnded,
  type PageTunnel,
  type TunnelRemoval,
  type TunnelRemovalResult,
  type TvSession,
} from './tv.ts';

const TARGET_WATCH_INTERVAL_MS = 1000;

// A covered control still takes remote focus, so it stays in an interactive snapshot.
const isInteractiveElement = (node: RawSnapshotNode) =>
  Boolean(node.hittable || node.editable || node.focused || isSnapshotNodeInteractionBlocked(node));
const BACKSPACE: KeyDefinition = { key: 'Backspace', code: 'Backspace', keyCode: 8 };
const READY_EXPRESSION = "document.readyState === 'complete' && !!document.body";
const SELECT_FOCUSED_CONTENTS = `(function () {
  var el = document.activeElement;
  if (!el) return;
  if (el.select) el.select();
  else if (el.isContentEditable) document.execCommand('selectAll');
})()`;

async function attachPage(
  session: TvSession,
  appId: string,
  tunnel: PageTunnel,
  signal: AbortSignal | undefined,
  timeoutMs = 30_000,
) {
  if (session.retirementAbort.signal.aborted) {
    session.tunnel = tunnel;
    detachPage(session);
    return await failAfterTeardown(
      settleTeardown(session),
      interruptedOpen(session, appId),
      signal,
    );
  }
  // Teardown closes only what the session holds, so the tunnel goes on it before the first await.
  session.tunnel = tunnel;
  session.appId = appId;
  const attached = () => session.tunnel === tunnel;
  tunnel.onClose(() => {
    if (attached()) detachPage(session);
  });
  try {
    const page = await connectCdp(tunnel.target);
    if (!attached()) {
      page.close();
      throw interruptedOpen(session, appId);
    }
    session.page = page;
    page.onClose(() => {
      if (session.page === page) detachPage(session);
    });
    page.on(appLog(session, appId).record);
    await Promise.all(['Runtime.enable', 'Log.enable'].map((method) => page.send(method)));
    // A launch can reload an app that was already running, so the page this connects to may
    // still be loading.
    const { settled: loaded } = await pollUntilSettled({
      deadline: Deadline.fromTimeoutMs(timeoutMs),
      intervalMs: 250,
      signal,
      settled: (ready) => ready || !attached(),
      probe: async () => await page.evaluate<boolean>(READY_EXPRESSION).catch(() => false),
    });
    if (!attached()) throw interruptedOpen(session, appId);
    if (!loaded) {
      throw new AppError('COMMAND_FAILED', `${appId} did not finish loading in ${timeoutMs}ms`, {
        hint: `Retry with open ${appId} --relaunch.`,
      });
    }
  } catch (error) {
    const interrupted = !attached();
    if (!interrupted) detachPage(session);
    return await failAfterTeardown(
      settleTeardown(session),
      interrupted ? interruptedOpen(session, appId) : error,
      signal,
    );
  }
  watchTarget(session, tunnel);
}

function interruptedOpen(session: TvSession, appId: string) {
  return new AppError(
    'COMMAND_FAILED',
    session.retirementAbort.signal.aborted
      ? `The ${session.label} TV lease ended while ${appId} was opening`
      : `The ${session.label} page closed while ${appId} was opening`,
  );
}

// An app that exits leaves the tunnel and the page socket open, and calls to it just time out.
// Only the inspector's target list shows that the page is gone.
function watchTarget(session: TvSession, tunnel: PageTunnel) {
  const { page } = session;
  const port = Number(new URL(tunnel.target.webSocketDebuggerUrl).port);
  const check = async () => {
    if (session.retirementAbort.signal.aborted || session.page !== page) return;
    const targets = await runTvOperation(session, () =>
      listTargets(port, session.retirementAbort.signal),
    ).catch(() => undefined);
    if (session.page !== page) return;
    const gone =
      targets &&
      !targets.some((target) => target.webSocketDebuggerUrl === tunnel.target.webSocketDebuggerUrl);
    if (gone) detachPage(session);
    else setTimeout(check, TARGET_WATCH_INTERVAL_MS).unref();
  };
  setTimeout(check, TARGET_WATCH_INTERVAL_MS).unref();
}

function appLog(session: TvSession, appId: string): PageLog {
  const existing = session.logs.get(appId);
  if (existing) return existing;
  const created = createPageLog();
  session.logs.set(appId, created);
  return created;
}

export function detachPage(session: TvSession) {
  const { page, tunnel } = session;
  session.page = undefined;
  session.tunnel = undefined;
  session.appId = undefined;
  page?.close();
  if (tunnel) startRemoval(session, () => tunnel.close());
}

function startRemoval(session: TvSession, remove: TunnelRemoval) {
  const pending: Promise<TunnelRemovalResult> = Promise.resolve()
    .then(remove)
    .then(
      () => {
        if (session.removals.get(remove) === entry) session.removals.delete(remove);
        return undefined;
      },
      (error: unknown) => {
        const failure = { error };
        if (session.removals.get(remove) === entry) session.removals.set(remove, failure);
        return failure;
      },
    );
  const entry = { pending };
  session.removals.set(remove, entry);
  return pending;
}

function settleTeardown(session: TvSession) {
  const attempts = Array.from(session.removals, ([remove, entry]) =>
    'pending' in entry ? entry.pending : startRemoval(session, remove),
  );
  return Promise.all(attempts).then((results) => results.find((failure) => failure !== undefined));
}

async function waitForTeardown(result: Promise<TunnelRemovalResult>, signal?: AbortSignal) {
  if (signal?.aborted) return undefined;
  if (!signal) return await result;
  return await new Promise<TunnelRemovalResult>((resolve) => {
    const cancelled = () => resolve(undefined);
    signal.addEventListener('abort', cancelled, { once: true });
    void result.then((failure) => {
      signal.removeEventListener('abort', cancelled);
      resolve(failure);
    });
  });
}

export async function finishTeardown(session: TvSession) {
  const failure = await settleTeardown(session);
  if (failure) throw failure.error;
}

/** Throws the error that ended the operation, naming a tunnel removal that failed in time with it. */
async function failAfterTeardown(
  teardown: Promise<TunnelRemovalResult>,
  primary: unknown,
  signal: AbortSignal | undefined,
): Promise<never> {
  const failure = await waitForTeardown(teardown, signal);
  if (failure) throw withTunnelRemoval(primary, failure.error);
  throw primary;
}

export function createPageInteractor(
  session: TvSession,
  remoteKeys: RemoteKeys,
  signal?: AbortSignal,
): Interactor {
  const { tv, label } = session;
  const pauseInput = (milliseconds: number) =>
    sleep(milliseconds, undefined, { signal: session.retirementAbort.signal });
  const unsupported = (what: string) => async (): Promise<never> => {
    throw new AppError('UNSUPPORTED_OPERATION', `${what} is not supported on ${label}`);
  };
  const page = () => {
    if (session.retirementAbort.signal.aborted) throw tvLeaseEnded(session);
    if (!session.page) {
      throw new AppError('COMMAND_FAILED', `No ${label} app is attached. Run open <appId> first.`);
    }
    return session.page;
  };
  const mouse = (params: Record<string, unknown>) =>
    page().send('Input.dispatchMouseEvent', params);

  // A single mouseMoved neither wakes a TV pointer cursor nor fires hover; a short wiggle ending
  // on the point does both.
  const hover = async (x: number, y: number) => {
    for (const [dx, dy] of [
      [-9, -6],
      [-6, -4],
      [-3, -2],
      [0, 0],
    ] as const) {
      await mouse({ type: 'mouseMoved', x: x + dx, y: y + dy });
      await pauseInput(60);
    }
  };

  const press = async (x: number, y: number, holdMs: number) => {
    await hover(x, y);
    const common = { x, y, button: 'left', clickCount: 1 };
    await mouse({ type: 'mousePressed', ...common });
    await pauseInput(holdMs);
    await mouse({ type: 'mouseReleased', ...common });
  };

  const pressKeyEvents = async (definition: KeyDefinition) => {
    for (const event of keyEvents(definition)) await page().send('Input.dispatchKeyEvent', event);
  };

  const pressKey = async (button: TvRemoteButton) => {
    const definition = remoteKeys[button];
    if (!definition) {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        `tv-remote ${button} is not supported on ${label}`,
        { supported: supportedRemoteButtons(remoteKeys) },
      );
    }
    await pressKeyEvents(definition);
  };

  const canceledInputError = (cause?: unknown) =>
    session.retirementAbort.signal.aborted
      ? tvLeaseEnded(session)
      : signal?.reason instanceof AppError
        ? signal.reason
        : createRequestCanceledError(undefined, cause);

  const insertText = async (text: string, delayMs = 0, priorSteps = 0) => {
    const [first = '', ...rest] = delayMs > 0 ? Array.from(text) : [text];
    const inputSignal = signal
      ? AbortSignal.any([session.retirementAbort.signal, signal])
      : session.retirementAbort.signal;
    let dispatchedSteps = priorSteps;
    try {
      if (signal?.aborted) throw canceledInputError(signal.reason);
      await page().send('Input.insertText', { text: first });
      dispatchedSteps += 1;
      for (const char of rest) {
        await sleep(delayMs, undefined, { signal: inputSignal });
        await page().send('Input.insertText', { text: char });
        dispatchedSteps += 1;
      }
    } catch (error) {
      const failure =
        !(error instanceof AppError) && inputSignal.aborted ? canceledInputError(error) : error;
      throw discloseDispatchAfterSteps(failure, dispatchedSteps);
    }
  };

  const run = <T>(operation: () => Promise<T>) => runTvOperation(session, operation);
  const runLifecycle = <T>(operation: () => Promise<T>): Promise<T> =>
    run(() => {
      const result = (session.lifecycle ?? Promise.resolve()).then(() => {
        if (session.retirementAbort.signal.aborted) throw tvLeaseEnded(session);
        return operation();
      });
      session.lifecycle = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    });

  return {
    open: (app, options) =>
      runLifecycle(async () => {
        detachPage(session);
        const failure = await waitForTeardown(settleTeardown(session), signal);
        if (session.retirementAbort.signal.aborted) throw interruptedOpen(session, app);
        if (session.removals.size && signal?.aborted) throw createRequestCanceledError();
        if (failure) throw failure.error;
        const tunnel = await tv.launch(app, {
          relaunch: options?.terminateRunningApp === true,
          signal,
          retainFailedRemoval: (remove, error) => {
            session.removals.set(remove, { error });
          },
        });
        await attachPage(session, app, tunnel, signal);
        return { launchedAppBundleId: app };
      }),
    openDevice: unsupported('Opening the device without an app'),
    close: (app) =>
      runLifecycle(async () => {
        detachPage(session);
        if (session.retirementAbort.signal.aborted) throw tvLeaseEnded(session);
        const teardown = settleTeardown(session);
        try {
          await tv.close(app, { signal });
        } catch (error) {
          return await failAfterTeardown(teardown, error, signal);
        }
        const failure = await teardown;
        if (failure) throw failure.error;
      }),
    tap: (x, y) => run(() => press(x, y, 100)),
    longPress: (x, y, durationMs = 800) => run(() => press(x, y, durationMs)),
    hover: (x, y) => run(() => hover(x, y)),
    focus: (x, y) => run(() => press(x, y, 100)),
    type: (text, delayMs) => run(() => insertText(text, delayMs)),
    fill: (x, y, text, delayMs) =>
      run(async () => {
        await press(x, y, 100);
        await page().evaluate(SELECT_FOCUSED_CONTENTS);
        if (text) await insertText(text, delayMs, 2);
        else await pressKeyEvents(BACKSPACE);
      }),
    // A wheel event has no duration, so durationMs does not apply.
    scroll: (direction, options) =>
      run(async () => {
        const viewport = await page().evaluate<{ width: number; height: number }>(
          '({ width: innerWidth, height: innerHeight })',
        );
        const area = options?.containerRect ?? { x: 0, y: 0, ...viewport };
        const span = direction === 'left' || direction === 'right' ? area.width : area.height;
        const distance = Math.round(options?.pixels ?? span * (options?.amount ?? 0.6));
        const delta: Record<ScrollDirection, { deltaX: number; deltaY: number }> = {
          up: { deltaX: 0, deltaY: -distance },
          down: { deltaX: 0, deltaY: distance },
          left: { deltaX: -distance, deltaY: 0 },
          right: { deltaX: distance, deltaY: 0 },
        };
        await mouse({
          type: 'mouseWheel',
          x: area.x + area.width / 2,
          y: area.y + area.height / 2,
          ...delta[direction],
        });
      }),
    screenshot: (outPath) =>
      run(async () => {
        // A hidden page renders no frames, so the capture would never answer.
        if ((await page().evaluate<string>('document.visibilityState')) === 'hidden') {
          throw new AppError(
            'COMMAND_FAILED',
            `${session.appId} is in the background, so there is no frame to capture`,
            { hint: `Bring it back with open ${session.appId}.` },
          );
        }
        const { data } = await page().send<{ data: string }>('Page.captureScreenshot', {
          format: 'png',
        });
        await writeFile(outPath, Buffer.from(data, 'base64'));
        return {};
      }),
    snapshot: (options = {}) =>
      run(async () => {
        const capture = await page().evaluate<SnapshotCapture>(SNAPSHOT_EXPRESSION);
        const captureScale = snapshotCaptureScaleFrom(capture.pageScale);
        const viewport = snapshotViewportSizeFrom({ x: 0, y: 0, ...capture.viewport });
        return shapeDesktopSurfaceSnapshot(
          stampSnapshotIdentity(
            {
              nodes: annotateSnapshotNodesCoveredByPolicy(
                capture.nodes,
                (node) => capture.covers[node.index] ?? false,
              ),
              truncated: capture.truncated,
              appName: capture.title,
              appBundleId: session.appId,
              // Page.captureScreenshot magnifies CSS px by the page scale and not by
              // devicePixelRatio: webOS reports 1.5 for a 1280x720 app yet captures it unscaled.
              ...(captureScale ? { captureScale } : {}),
              ...(viewport ? { viewport } : {}),
            },
            { backend: 'android', producer: 'cdp-dom' },
          ),
          options,
          isInteractiveElement,
        );
      }),
    back: () => run(() => pressKey('back')),
    tvRemote: (button) => run(() => pressKey(button)),
    setOrientation: unsupported('Orientation'),
    setSetting: unsupported('Settings'),
  };
}
