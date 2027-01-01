import { setTimeout as abortableSleep } from 'node:timers/promises';
import type { DeviceRotation, HardwareButton } from '@agent-device/contracts/device';
import type { BackMode } from '@agent-device/contracts/back-mode';
import type {
  Interactor,
  ScreenshotOptions,
  SnapshotOptions,
  SnapshotResult,
  KeyboardDismissResult,
  KeyboardEnterResult,
  KeyboardStatusResult,
} from '@agent-device/contracts/interactor-types';
import type { GesturePlan } from '@agent-device/contracts/gesture-plan-types';
import type { ScrollExecutionOptions } from '@agent-device/contracts/scroll-command';
import {
  type ScrollDirection,
  buildScrollGesturePlan,
  isSplitViewContactOrigin,
  splitViewUnavailableError,
} from '@agent-device/contracts/scroll-gesture';
import type { TvRemoteButton } from '@agent-device/contracts/tv-remote';
import type { SettingOptions } from '@agent-device/contracts/settings';
import { snapshotViewportSizeFrom } from '@agent-device/kernel/rect';
import {
  AppError,
  createRequestCanceledError,
  discloseDispatchAfterSteps,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import {
  capabilitySupported,
  unsupportedCapabilityMessage,
  type CloudWebDriverOperation,
  type CloudWebDriverProviderCapabilities,
} from './capabilities.ts';
import type { W3CPointerAction, WebDriverClient, WebDriverWindowRect } from './webdriver-client.ts';
import { isWebDriverRequestTimeout } from './webdriver-transport.ts';
import { touchPointer } from './webdriver-gestures.ts';
import {
  scrollFrameFromAndroidWebDriverSource,
  scrollFrameFromIosWebDriverSource,
} from './webdriver-scroll-frame.ts';
import { setWebDriverOrientation } from './webdriver-orientation.ts';

/** Why WebDriver text entry refused. */
const WEBDRIVER_TEXT_ENTRY_REASONS = {
  // `fill` has no focused element reference to clear before it types the replacement text.
  textEntryClearTargetUnavailable: { reason: 'text_entry_clear_target_unavailable' },
} as const satisfies ReasonTable<'webdriver provider'>;

/**
 * How long a tapped field gets to take text entry focus before `fill` gives up.
 * Mirrors the Apple runner's `TextEntryTiming.readinessTimeout`
 * (RunnerTests+TextEntry.swift), which owns this discipline locally.
 */
const TEXT_ENTRY_READINESS_TIMEOUT_MS = 2_000;
const TEXT_ENTRY_READINESS_POLL_MS = 100;
/**
 * One focused-element probe's own transport bound. Well under the readiness budget it
 * serves, so a single hung probe cannot stretch that budget out toward the
 * WebDriver client's much longer default request timeout.
 */
const TEXT_ENTRY_PROBE_TIMEOUT_MS = 1_500;
const SNAPSHOT_KEYBOARD_PROBE_TIMEOUT_MS = 500;

const SNAPSHOT_VIEWPORT_PROBE_TIMEOUT_MS = 500;

/** The Android `KEYCODE_ENTER` the IME's return key sends. */
const ANDROID_KEYCODE_ENTER = 66;
/** How a WebDriver dismiss lowers the iOS keyboard: Appium's hide-keyboard route. */
const WEBDRIVER_DISMISS_MECHANISM = 'appium-hide-keyboard';

/** Global-timer based, so text-entry readiness can be exercised on a fake clock. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Nothing took text-entry focus within the readiness budget, so `sendKeys`
 * would go to whatever else holds first responder — or nowhere. #1658 is
 * precisely the report of that being answered with "Filled N chars", so this
 * fails instead of typing: the caller gets a refusal it must handle, and the
 * field is left untouched rather than half-written.
 */
function textEntryFocusNotObservedError(x: number, y: number, detail: string): AppError {
  return new AppError('COMMAND_FAILED', `fill tapped (${x}, ${y}) but ${detail}`, {
    reason: 'text_entry_focus_not_observed',
    x,
    y,
    hint: 'The tap most likely missed the field. Re-check the target with snapshot -i and fill the element it reports, rather than retrying the same coordinates.',
  });
}

function textEntryClearTargetUnavailableError(): AppError {
  return new AppError(
    'UNSUPPORTED_OPERATION',
    'fill requires a focused element reference to clear and replace the field',
    { reason: WEBDRIVER_TEXT_ENTRY_REASONS.textEntryClearTargetUnavailable.reason },
  );
}

function rectContains(rect: WebDriverWindowRect, x: number, y: number): boolean {
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
}

export type WebDriverInteractorOptions = {
  client: WebDriverClient;
  backend: Extract<SnapshotResult['backend'], 'android' | 'xctest'>;
  capabilities: CloudWebDriverProviderCapabilities;
  targetId?: string;
  /** Cancels paced text entry with the command that asked for it. */
  signal?: AbortSignal;
};

/** The Android keyevents for the system buttons, as the local Android owner sends them. */
const ANDROID_SYSTEM_BUTTON_KEYCODES = { home: 3, appSwitcher: 187 } as const;

/** `mobile: deviceInfo` answers in well under a second; this bounds a hub that stalls. */
const DISPLAY_DENSITY_READ_BUDGET_MS = 5_000;

export function createWebDriverInteractor(options: WebDriverInteractorOptions): Interactor {
  return new WebDriverInteractor(
    options.client,
    options.backend,
    options.capabilities,
    options.targetId,
    options.signal,
  );
}

class WebDriverInteractor implements Interactor {
  private readonly client: WebDriverClient;
  private readonly backend: Extract<SnapshotResult['backend'], 'android' | 'xctest'>;
  private readonly capabilities: CloudWebDriverProviderCapabilities;
  private readonly targetId: string | undefined;
  private readonly signal: AbortSignal | undefined;

  constructor(
    client: WebDriverClient,
    backend: Extract<SnapshotResult['backend'], 'android' | 'xctest'>,
    capabilities: CloudWebDriverProviderCapabilities,
    targetId?: string,
    signal?: AbortSignal,
  ) {
    this.client = client;
    this.backend = backend;
    this.capabilities = capabilities;
    this.targetId = targetId;
    this.signal = signal;
  }

  async open(
    app: string,
    options?: {
      activity?: string;
      appBundleId?: string;
      launchConsole?: string;
      launchArgs?: string[];
      url?: string;
    },
  ): Promise<void> {
    if (options?.url) {
      // XCUITest's deep-link extension names the target app `bundleId`; UiAutomator2's `package`.
      const target = this.backend === 'xctest' ? { bundleId: app } : { package: app };
      await this.client.executeScript('mobile: deepLink', [{ url: options.url, ...target }]);
      return;
    }
    const appId = options?.appBundleId ?? app;
    if (!appId) return;
    await this.client.activateApp(appId);
  }

  /**
   * A leased cloud session is already the foreground device, so there is nothing to raise. Both
   * Appium drivers require an app id for `mobile: activateApp`.
   */
  async openDevice(): Promise<void> {}

  async close(app: string): Promise<void> {
    if (!app) return;
    await this.client.terminateApp(app);
  }

  async tap(x: number, y: number): Promise<Record<string, unknown>> {
    this.requireSupport('tap');
    await this.pointerGesture('tap', [
      { type: 'pointerMove', duration: 0, x, y },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerUp', button: 0 },
    ]);
    return { backend: 'webdriver', x, y };
  }

  async doubleTap(x: number, y: number): Promise<Record<string, unknown>> {
    this.requireSupport('doubleTap');
    await this.pointerGesture('doubleTap', [
      { type: 'pointerMove', duration: 0, x, y },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerUp', button: 0 },
      { type: 'pause', duration: 80 },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerUp', button: 0 },
    ]);
    return { backend: 'webdriver', x, y };
  }

  async swipe(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs = 400,
  ): Promise<Record<string, unknown>> {
    this.requireSupport('swipe');
    await this.pointerGesture('swipe', [
      { type: 'pointerMove', duration: 0, x: x1, y: y1 },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerMove', duration: durationMs, x: x2, y: y2 },
      { type: 'pointerUp', button: 0 },
    ]);
    return { backend: 'webdriver', x1, y1, x2, y2, durationMs };
  }

  async longPress(x: number, y: number, durationMs = 600): Promise<Record<string, unknown>> {
    this.requireSupport('longPress');
    await this.pointerGesture('longPress', [
      { type: 'pointerMove', duration: 0, x, y },
      { type: 'pointerDown', button: 0 },
      { type: 'pause', duration: durationMs },
      { type: 'pointerUp', button: 0 },
    ]);
    return { backend: 'webdriver', x, y, durationMs };
  }

  async focus(x: number, y: number): Promise<Record<string, unknown>> {
    return await this.tap(x, y);
  }

  async type(text: string, delayMs = 0): Promise<void> {
    this.requireSupport('type');
    await this.sendPacedText(text, delayMs, (chunk) => this.client.sendKeys(chunk));
  }

  async fill(x: number, y: number, text: string, delayMs = 0): Promise<Record<string, unknown>> {
    this.requireSupport('fill');
    // Capture identity before the tap so post-tap geometry can distinguish a
    // re-fill from a missed tap that left the previous field focused.
    const active = await this.client.activeElementReference(TEXT_ENTRY_PROBE_TIMEOUT_MS);
    if (active === 'unsupported') throw textEntryClearTargetUnavailableError();
    const focusedBeforeTap = active === 'none' ? undefined : active.id;
    let dispatchedSteps = 0;
    try {
      this.throwIfCanceled();
      await this.tap(x, y);
      dispatchedSteps += 1;
      const focusedElementId = await this.awaitTextEntryReadiness(focusedBeforeTap, x, y);
      this.throwIfCanceled();
      await this.client.clearElement(focusedElementId);
      dispatchedSteps += 1;
      if (text.length > 0) {
        await this.sendPacedText(text, delayMs, (chunk) =>
          this.client.sendElementKeys(focusedElementId, chunk),
        );
      }
    } catch (error) {
      throw discloseDispatchAfterSteps(error, dispatchedSteps);
    }
    return { backend: 'webdriver', x, y, text, textEntryReadiness: 'focused-element' };
  }

  private async sendPacedText(
    text: string,
    delayMs: number,
    sendFirst: (chunk: string) => Promise<void>,
  ): Promise<void> {
    // Appium on Android rewrites the whole field from its read-back text, which is bullets in a
    // password field, so a second request would corrupt the value.
    const paced = delayMs > 0 && this.backend === 'xctest';
    const chunks = paced ? Array.from(text) : [text];
    let dispatchedSteps = 0;
    try {
      for (const [index, chunk] of chunks.entries()) {
        if (index > 0) await abortableSleep(delayMs, undefined, { signal: this.signal });
        else this.throwIfCanceled();
        // Later characters follow the focus: WebDriverAgent taps an element that lost it, which
        // would undo the move to the next box of a one-time code.
        await (index === 0 ? sendFirst(chunk) : this.client.sendKeys(chunk));
        dispatchedSteps += 1;
      }
    } catch (error) {
      const failure =
        !(error instanceof AppError) && this.signal?.aborted
          ? this.canceledTextEntry(error)
          : error;
      throw discloseDispatchAfterSteps(failure, dispatchedSteps);
    }
  }

  private throwIfCanceled(): void {
    if (this.signal?.aborted) throw this.canceledTextEntry(this.signal.reason);
  }

  /** A new error each time: the signal's reason is shared, so the step count cannot go on it. */
  private canceledTextEntry(cause: unknown): AppError {
    const reason: unknown = this.signal?.reason;
    return createRequestCanceledError(
      reason instanceof AppError ? reason.details : undefined,
      cause,
    );
  }

  async scroll(
    direction: ScrollDirection,
    options?: ScrollExecutionOptions,
  ): Promise<Record<string, unknown>> {
    this.requireSupport('scroll');
    const durationMs = options?.durationMs ?? 350;
    await this.client.hideKeyboard().catch(() => undefined);
    const rect = await this.scrollGestureFrame();
    const plan = buildScrollGesturePlan({
      direction,
      amount: options?.amount,
      pixels: options?.pixels,
      referenceWidth: rect.width,
      referenceHeight: rect.height,
      referenceOrigin: { x: rect.x, y: rect.y },
      ...(options?.containerRect === undefined ? {} : { container: options.containerRect }),
    });
    await this.swipe(plan.x1, plan.y1, plan.x2, plan.y2, durationMs);
    return { backend: 'webdriver', ...plan, distance: plan.pixels, durationMs };
  }

  async gestureViewport(): Promise<WebDriverWindowRect> {
    return await this.scrollGestureFrame();
  }

  /**
   * UiAutomator2's `mobile: deviceInfo` reports the display density in dpi (`displayDensity`), and
   * Android defines one dp as one pixel at 160 dpi. A hub that answers without it has none.
   */
  async readDisplayDensity(options?: { signal?: AbortSignal }): Promise<number | undefined> {
    if (this.capabilities.platform !== 'android') return undefined;
    // One budget for the whole read, resends included, so a stalled hub cannot hold the request.
    const budget = AbortSignal.timeout(DISPLAY_DENSITY_READ_BUDGET_MS);
    const signal = options?.signal ? AbortSignal.any([options.signal, budget]) : budget;
    const info = await this.client.executeReadScript('mobile: deviceInfo', [{}], {
      signal,
      timeoutMs: DISPLAY_DENSITY_READ_BUDGET_MS,
    });
    const dpi =
      typeof info === 'object' && info !== null && 'displayDensity' in info
        ? Number(info.displayDensity)
        : Number.NaN;
    return Number.isFinite(dpi) && dpi > 0 ? dpi / 160 : undefined;
  }

  async performGesture(plan: GesturePlan): Promise<Record<string, unknown>> {
    if (plan.topology === 'single' && isSplitViewContactOrigin(plan.contactOrigin)) {
      throw splitViewUnavailableError('WebDriver providers do not support Split View');
    }
    this.requireSupport(webDriverOperationForGesture(plan));
    await this.client.performActions(
      plan.pointers.map((pointer) =>
        touchPointer(`gesture-pointer-${pointer.pointerId}`, pointerActions(pointer.samples)),
      ),
    );
    await this.client.releaseActions().catch(() => undefined);
    return { backend: 'webdriver-w3c-actions' };
  }

  async screenshot(outPath: string, _options?: ScreenshotOptions): Promise<void> {
    this.requireSupport('screenshot');
    await this.client.screenshot(outPath);
  }

  async snapshot(options?: SnapshotOptions) {
    this.requireSupport('snapshot');
    return await this.captureSource(options?.signal);
  }

  /**
   * One page-source read, bound to the request that asked for it. Providers answer
   * commands one at a time, so a read the client merely gave up on is not gone: the
   * driver keeps walking the tree and every later command queues behind it (#2509).
   */
  private async captureSource(signal?: AbortSignal) {
    const viewportBefore =
      this.backend === 'android' ? await this.readAndroidSnapshotViewport(signal) : undefined;
    const source = await this.readSource(signal);
    signal?.throwIfAborted();
    const visibility = await this.readSnapshotKeyboardVisibility(signal);
    if (this.backend === 'xctest') {
      const { acquireWebDriverIosSnapshot } = await import('./webdriver-ios-snapshot.ts');
      return acquireWebDriverIosSnapshot(source, this.targetId, visibility);
    }
    const { parseWebDriverAndroidSnapshotNodes } = await import('./webdriver-android-source.ts');
    const [{ acquireProviderKeyboard }, { stampSnapshotIdentity }] = await Promise.all([
      import('@agent-device/contracts/tap-keyboard-occlusion'),
      import('@agent-device/contracts/snapshot-producers'),
    ]);
    const nodes = parseWebDriverAndroidSnapshotNodes(source);
    const viewportAfter =
      viewportBefore === undefined ? undefined : await this.readAndroidSnapshotViewport(signal);
    const viewport =
      viewportBefore !== undefined &&
      viewportAfter !== undefined &&
      viewportBefore.width === viewportAfter.width &&
      viewportBefore.height === viewportAfter.height
        ? viewportBefore
        : undefined;
    return stampSnapshotIdentity(
      {
        ...acquireProviderKeyboard({ nodes, viewport: null, visibility }),
        ...(viewport === undefined ? {} : { viewport }),
      },
      { backend: 'android', producer: 'appium-source' },
    );
  }

  /**
   * W3C window rect has no server-side deadline. The transport bound limits client
   * waiting; Appium can keep its command lock until the downstream read finishes.
   */
  private async readAndroidSnapshotViewport(signal?: AbortSignal) {
    try {
      const rect = await this.client.windowRect({
        timeoutMs: SNAPSHOT_VIEWPORT_PROBE_TIMEOUT_MS,
        retryAttempts: 0,
        ...(signal === undefined ? {} : { signal }),
      });
      return snapshotViewportSizeFrom(rect);
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  }

  private async readSnapshotKeyboardVisibility(
    signal?: AbortSignal,
  ): Promise<boolean | 'unsupported' | 'failed'> {
    try {
      const visibility = await this.client.isKeyboardShown(
        SNAPSHOT_KEYBOARD_PROBE_TIMEOUT_MS,
        signal,
      );
      signal?.throwIfAborted();
      return visibility;
    } catch {
      signal?.throwIfAborted();
      return 'failed';
    }
  }

  private async readSource(signal?: AbortSignal): Promise<string> {
    try {
      return await this.client.source(signal === undefined ? {} : { signal });
    } catch (error) {
      if (!isWebDriverRequestTimeout(error)) throw error;
      throw webDriverSourceTimeoutError(error);
    }
  }

  async back(_mode?: BackMode): Promise<void> {
    this.requireSupport('back');
    await this.client.back();
  }

  /**
   * UiAutomator2 registers no `mobile: pressButton`, so Android presses KEYCODE_HOME through
   * `mobile: pressKey`, the keyevent the local Android owner sends. XCUITest presses its `home`
   * button.
   */
  async home(): Promise<void> {
    this.requireSupport('home');
    if (this.backend === 'android') {
      await this.client.executeScript('mobile: pressKey', [
        { keycode: ANDROID_SYSTEM_BUTTON_KEYCODES.home },
      ]);
      return;
    }
    await this.client.executeScript('mobile: pressButton', [{ name: 'home' }]);
  }

  async setOrientation(orientation: DeviceRotation): Promise<void> {
    this.requireSupport('orientation');
    await setWebDriverOrientation(this.client, this.backend, orientation);
  }

  /**
   * Android presses KEYCODE_APP_SWITCH through `mobile: pressKey`. XCUITest `mobile: pressButton`
   * has no app-switcher button, so the iOS capability map refuses before this leg.
   */
  async appSwitcher(): Promise<void> {
    this.requireSupport('appSwitcher');
    await this.client.executeScript('mobile: pressKey', [
      { keycode: ANDROID_SYSTEM_BUTTON_KEYCODES.appSwitcher },
    ]);
  }

  /**
   * The volume legs split by backend because the two drivers expose different routes: XCUITest
   * answers `mobile: pressButton` with the `volumeup`/`volumedown` names (the only hardware-key
   * route it exposes), while UiAutomator2 registers no pressButton at all and presses the
   * KEYCODE_VOLUME_UP/DOWN keycodes through `mobile: pressKey` — the same keyevents the local
   * Android owner sends. The press lands on the system, which is what the command claims.
   */
  async volumeUp(): Promise<void> {
    await this.pressVolumeKey('volumeUp', 'volumeup');
  }

  async volumeDown(): Promise<void> {
    await this.pressVolumeKey('volumeDown', 'volumedown');
  }

  private async pressVolumeKey(
    button: 'volumeUp' | 'volumeDown',
    xcuiButtonName: string,
  ): Promise<void> {
    if (this.backend === 'android') {
      await this.pressAndroidHardwareKey(button);
      return;
    }
    this.requireSupport(button);
    await this.client.executeScript('mobile: pressButton', [{ name: xcuiButtonName }]);
  }

  /**
   * Android presses KEYCODE_POWER through `mobile: pressKey`, the same keycode the local owner
   * sends through `input keyevent`. iOS has no power press in any Appium route, and its
   * capability map declares `power` unsupported, so the declaration refuses before this leg.
   */
  async power(): Promise<void> {
    await this.pressAndroidHardwareKey('power');
  }

  private async pressAndroidHardwareKey(button: HardwareButton): Promise<void> {
    this.requireSupport(button);
    const { HARDWARE_BUTTON_NAME_LABELS } = await import('@agent-device/contracts/device');
    const { toAndroidTvRemoteKeyevent } = await import('@agent-device/contracts/tv-remote');
    const keycode = Number(toAndroidTvRemoteKeyevent(HARDWARE_BUTTON_NAME_LABELS[button]));
    await this.client.executeScript('mobile: pressKey', [{ keycode }]);
  }

  async mute(): Promise<void> {
    await this.pressAndroidHardwareKey('mute');
  }

  async sleep(): Promise<void> {
    await this.pressAndroidHardwareKey('sleep');
  }

  async wake(): Promise<void> {
    await this.pressAndroidHardwareKey('wake');
  }

  async mediaPlayPause(): Promise<void> {
    await this.pressAndroidHardwareKey('mediaPlayPause');
  }

  async mediaNext(): Promise<void> {
    await this.pressAndroidHardwareKey('mediaNext');
  }

  async mediaPrevious(): Promise<void> {
    await this.pressAndroidHardwareKey('mediaPrevious');
  }

  async mediaRewind(): Promise<void> {
    await this.pressAndroidHardwareKey('mediaRewind');
  }

  async mediaFastForward(): Promise<void> {
    await this.pressAndroidHardwareKey('mediaFastForward');
  }

  async tvRemote(_button: TvRemoteButton, _durationMs?: number): Promise<void> {
    this.unsupported('tvRemote');
  }

  /** Android only: the Appium keyboard probe is the IME probe this result shape names. */
  async keyboardStatus(): Promise<KeyboardStatusResult> {
    this.requireSupport('keyboard');
    return { kind: 'ime-probe', visible: await this.keyboardVisible() };
  }

  /**
   * A keyboard that is not up is left alone: Appium refuses the hide-keyboard route when no soft
   * keyboard shows, and native dismiss answers an already-hidden keyboard with success. Only a
   * keyboard seen up, or one the driver cannot report, is asked down.
   */
  async keyboardDismiss(): Promise<KeyboardDismissResult> {
    this.requireSupport('keyboard');
    const wasVisible = await this.keyboardVisibility();
    if (wasVisible === false)
      return this.dismissResult({ wasVisible, visible: false, dismissed: false });
    await this.client.hideKeyboard();
    const visible = await this.keyboardVisibilityAfterMutation();
    return this.dismissResult({
      ...(wasVisible === undefined ? {} : { wasVisible }),
      ...(visible === undefined ? {} : { visible, dismissed: wasVisible === true && !visible }),
    });
  }

  private dismissResult(echo: {
    wasVisible?: boolean;
    visible?: boolean;
    dismissed?: boolean;
  }): KeyboardDismissResult {
    return this.backend === 'android'
      ? { kind: 'ime-probe', ...echo }
      : { kind: 'mechanism', mechanism: WEBDRIVER_DISMISS_MECHANISM, ...echo };
  }

  /**
   * Android presses the Enter keycode through the driver, the same key the IME's return key
   * sends. XCUITest exposes no key press, so iOS types a newline into the focused field, which
   * the return key also does; the keyboard visibility around it is the echo the Apple runner
   * reports too.
   */
  async keyboardEnter(): Promise<KeyboardEnterResult> {
    this.requireSupport('keyboard');
    if (this.backend === 'android') {
      await this.client.executeScript('mobile: pressKey', [{ keycode: ANDROID_KEYCODE_ENTER }]);
      return { kind: 'android-acknowledged' };
    }
    const wasVisible = await this.keyboardVisibility();
    await this.client.sendKeys('\n');
    const visible = await this.keyboardVisibilityAfterMutation();
    return {
      kind: 'visibility-echo',
      ...(wasVisible === undefined ? {} : { wasVisible }),
      ...(visible === undefined ? {} : { visible }),
    };
  }

  /**
   * The echo read after a key press or dismiss landed. A probe that fails there must not turn
   * the landed mutation into a failure a caller would retry, so it reads as no echo.
   */
  private async keyboardVisibilityAfterMutation(): Promise<boolean | undefined> {
    try {
      return await this.keyboardVisibility();
    } catch {
      return undefined;
    }
  }

  /** The keyboard probe's answer, or `undefined` when this driver has no such route. */
  private async keyboardVisibility(): Promise<boolean | undefined> {
    const shown = await this.client.isKeyboardShown(TEXT_ENTRY_PROBE_TIMEOUT_MS);
    return shown === 'unsupported' ? undefined : shown;
  }

  /** The keyboard probe's answer where the result shape requires one. */
  private async keyboardVisible(): Promise<boolean> {
    const shown = await this.keyboardVisibility();
    if (shown === undefined) {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'This driver does not implement the keyboard visibility route.',
        {
          provider: this.capabilities.provider,
          platform: this.capabilities.platform,
          operation: 'keyboard',
        },
      );
    }
    return shown;
  }

  async readClipboard(): Promise<string> {
    this.requireSupport('clipboard.read');
    const value = await this.client.executeReadScript('mobile: getClipboard', [{}]);
    // Appium carries clipboard text as base64-encoded UTF-8 in both directions.
    return typeof value === 'string' ? Buffer.from(value, 'base64').toString('utf8') : '';
  }

  async writeClipboard(text: string): Promise<void> {
    this.requireSupport('clipboard.write');
    const content = Buffer.from(text, 'utf8').toString('base64');
    await this.client.executeScript('mobile: setClipboard', [{ content }]);
  }

  async setSetting(
    _setting: string,
    _state: string,
    _appId?: string,
    _options?: SettingOptions,
  ): Promise<Record<string, unknown> | void> {
    this.unsupported('settings');
  }

  /**
   * The cloud twin of the local Apple runner's focus -> readiness -> type
   * pipeline (RunnerTests+TextEntry.swift). A WebView input does not take first
   * responder synchronously with the tap: the page has to process the touch and
   * raise the keyboard. `fill` used to send its keys in the very next request,
   * so on a slow web login form they landed with nothing focused — reported as
   * "Filled N chars" while the field kept its placeholder. That is also why
   * tapping and filling as two separate commands was the reliable workaround:
   * only the round trip between them gave the field time to focus.
   */
  private async awaitTextEntryReadiness(
    focusedBeforeTap: string | undefined,
    x: number,
    y: number,
  ): Promise<string> {
    const deadline = Date.now() + TEXT_ENTRY_READINESS_TIMEOUT_MS;
    // Confirm the focused element itself. Keyboard visibility
    // can only witness that *a* field took focus, never *which* — which is why
    // filling a second field in an already-open form could send its keys to the
    // first one.
    //
    // The question is whether OUR tap moved focus, so compare against what held
    // it before. Identity rather than geometry, because focusing a field can
    // re-lay it out: tapping Safari's collapsed address bar expands it into a
    // taller search field that no longer contains the point that was tapped, so
    // a containment-only rule refuses a fill that plainly worked. Containment
    // still earns its place as the second half of the test — re-filling the
    // field that is ALREADY focused moves nothing, and only geometry can tell
    // that from a tap that missed everything.
    let focusedElementId: string | undefined;
    const focus = await this.pollWithinBudget(deadline, async (timeoutMs) => {
      const active = await this.client.activeElement(timeoutMs);
      if (active === 'unsupported') return 'abandon';
      if (active === 'none') return 'retry';
      const moved = active.id !== focusedBeforeTap;
      if (!moved && !rectContains(active.rect, x, y)) return 'retry';
      focusedElementId = active.id;
      return 'satisfied';
    });
    if (focusedElementId !== undefined) return focusedElementId;
    if (focus === 'abandon') throw textEntryClearTargetUnavailableError();
    throw textEntryFocusNotObservedError(
      x,
      y,
      'nothing there took text-entry focus, so the text was not sent',
    );
  }

  /**
   * Polls until `probe` is satisfied or the readiness budget runs out, bounding
   * BOTH the probe's own transport timeout and the sleep between attempts by
   * what remains — a probe handed the full fixed timeout near the deadline
   * would otherwise finish well after the budget it was meant to respect.
   *
   * A probe that throws is tolerated: the loop has further attempts, and one
   * transient grid error should not fail a fill that would have succeeded. But
   * a budget that expires without a single answered probe rethrows, so a dead
   * session or an auth rejection surfaces as itself instead of being reported
   * as a tap that missed its field.
   */
  private async pollWithinBudget(
    deadline: number,
    probe: (timeoutMs: number) => Promise<'satisfied' | 'abandon' | 'retry'>,
  ): Promise<'satisfied' | 'abandon' | 'expired'> {
    let answered = false;
    let lastError: unknown;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        const verdict = await probe(Math.min(TEXT_ENTRY_PROBE_TIMEOUT_MS, remaining));
        answered = true;
        if (verdict !== 'retry') return verdict;
      } catch (error) {
        lastError = error;
      }
      const left = deadline - Date.now();
      if (left <= 0) break;
      await sleep(Math.min(TEXT_ENTRY_READINESS_POLL_MS, left));
    }
    if (!answered && lastError !== undefined) throw lastError;
    return 'expired';
  }

  private async pointerGesture(name: string, actions: W3CPointerAction[]): Promise<void> {
    await this.client.performActions([touchPointer(name, actions)]);
    // Some Appium grids accept W3C actions but reject DELETE /actions. A failed
    // best-effort input-state reset should not make the completed gesture fail.
    await this.client.releaseActions().catch(() => undefined);
  }

  private async scrollGestureFrame(): Promise<WebDriverWindowRect> {
    const sourceFrame = await this.client
      .source()
      .then((source) =>
        this.backend === 'xctest'
          ? scrollFrameFromIosWebDriverSource(source)
          : scrollFrameFromAndroidWebDriverSource(source),
      )
      .catch(() => undefined);
    if (sourceFrame) return sourceFrame;
    return await this.client.windowRect();
  }

  private requireSupport(operation: CloudWebDriverOperation): void {
    if (capabilitySupported(this.capabilities, operation)) return;
    this.unsupported(operation);
  }

  private unsupported(operation: CloudWebDriverOperation): never {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      unsupportedCapabilityMessage(this.capabilities, operation),
      {
        provider: this.capabilities.provider,
        platform: this.capabilities.platform,
        operation,
      },
    );
  }
}

function pointerActions(samples: GesturePlan['pointers'][number]['samples']): W3CPointerAction[] {
  const first = samples[0];
  if (!first) throw new AppError('INVALID_ARGS', 'WebDriver gesture pointer requires samples');
  const actions: W3CPointerAction[] = [
    { type: 'pointerMove', duration: 0, x: first.point.x, y: first.point.y },
    { type: 'pointerDown', button: 0 },
  ];
  for (let index = 1; index < samples.length; index += 1) {
    const previous = samples[index - 1]!;
    const sample = samples[index]!;
    actions.push({
      type: 'pointerMove',
      duration: sample.offsetMs - previous.offsetMs,
      x: sample.point.x,
      y: sample.point.y,
    });
  }
  actions.push({ type: 'pointerUp', button: 0 });
  return actions;
}

function webDriverOperationForGesture(plan: GesturePlan): CloudWebDriverOperation {
  if (plan.topology === 'single') return 'swipe';
  switch (plan.intent) {
    case 'pan':
    case 'transform':
      return 'transformGesture';
    case 'pinch':
      return 'pinch';
    case 'rotate':
      return 'rotateGesture';
    case 'tap':
      // Two-contact transform support does not prove a provider delivers up to five simultaneous
      // contacts, so a tap needs its own opt-in.
      return 'tapGesture';
  }
}

/**
 * A source read that ran out of budget is the one WebDriver timeout a caller can
 * do something about, and #2509 showed it reading as an unexplained hang: the
 * driver answers this call by walking the live UI tree, so a screen that never
 * goes idle — looping video, live ticker, continuous animation — gives the walk no
 * reason to settle. The transport's reason code is kept as-is; what the capture
 * adds is what the wait was waiting for, and the one thing the caller cannot do,
 * since this read's budget is the transport's own and no wider than the command's
 * `--timeout` envelope around it.
 */
function webDriverSourceTimeoutError(error: AppError): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'The cloud driver did not finish reading the screen in its budget.',
    {
      ...error.details,
      hint:
        'A screen that never goes idle (looping video, live ticker, continuous animation) ' +
        "gives the driver no moment to read the UI tree. This read has the transport's own " +
        'budget and does not grow with --timeout; take a screenshot, or drive the screen from ' +
        'refs an earlier snapshot already captured.',
    },
    error,
  );
}
