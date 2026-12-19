import { PLATFORM_RUNTIME_REASONS } from '@agent-device/contracts/platform-runtime';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepLinkTarget } from '@agent-device/contracts/command';
import type { ScrollExecutionOptions } from '@agent-device/contracts/scroll-command';
import {
  buildScrollGesturePlan,
  isSplitViewContactOrigin,
  splitViewUnavailableError,
  type ScrollDirection,
} from '@agent-device/contracts/scroll-gesture';
import type {
  ApplicationLaunchReport,
  Interactor,
  ScreenshotOptions,
  SnapshotRuntimeResult,
  SnapshotOptions,
} from '@agent-device/contracts/interactor-types';
import type { DeviceRotation } from '@agent-device/contracts/device';
import type { GesturePlan } from '@agent-device/contracts/gesture-plan-types';
import {
  parseAppearanceAction,
  parsePermissionAction,
  parsePermissionTarget,
  type SettingOptions,
} from '@agent-device/contracts/settings';
import type {
  MobilePermissionTarget,
  PermissionAction,
} from '@agent-device/contracts/settings-catalog';
import {
  AppError,
  discloseDispatch,
  discloseDispatchAfterSteps,
  REQUEST_CANCELED_REASONS,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { setTimeout as sleep } from 'node:timers/promises';
import type { RevylSession } from './revyl-session.ts';
import { captureRevylSnapshot, createRevylSnapshotReader } from './snapshot.ts';

/** Why a Revyl interaction cannot run or be trusted. */
const REVYL_INTERACTOR_REASONS = {
  // The session runs no app, so a close or setting that names one has nothing to act on.
  appNotLaunched: { reason: 'provider-app-not-launched' },
  // The session reports no viewport, so a scroll distance or screenshot density has nothing to scale by.
  viewportUnavailable: { reason: 'provider-viewport-unavailable' },
  // Revyl answered a worker action with a value outside the field's own range.
  invalidResponse: { reason: 'provider-invalid-response' },
  // The session is attached with a device credential, and Revyl runs this action only for an account credential.
  deviceCredentialLimit: { reason: 'provider-device-credential-limit' },
} as const satisfies ReasonTable<'revyl provider'>;

/** The settings whose worker actions Revyl refuses for a device credential. */
const DEVICE_CREDENTIAL_REFUSED_SETTINGS: ReadonlySet<string> = new Set([
  'appearance',
  'location',
  'permission',
  'clear-app-state',
]);

/** Revyl's worker holds the touch this long when the caller names no hold. */
const DEFAULT_LONG_PRESS_DURATION_MS = 1_500;

/** The orientation names `/set_orientation` takes for each rotation on a worker that rotates precisely. */
const REVYL_ORIENTATIONS = {
  portrait: 'portrait',
  'landscape-left': 'landscape_left',
  'landscape-right': 'landscape_right',
  'portrait-upside-down': 'upside_down',
} as const satisfies Record<DeviceRotation, string>;

/**
 * A worker without precise orientation (an iOS simulator) takes `portrait` and `landscape`, and its
 * `landscape` turns the device's top to the left: landscape-left.
 */
const REVYL_IMPRECISE_ORIENTATIONS: Partial<Record<DeviceRotation, string>> = {
  portrait: 'portrait',
  'landscape-left': 'landscape',
};

/**
 * The Maestro permission names `/set_permissions` takes. `contacts-limited` and `location-always`
 * have no Maestro name of their own, so they are absent and refused.
 */
const REVYL_PERMISSIONS = {
  all: 'all',
  camera: 'camera',
  microphone: 'microphone',
  photos: 'photos',
  contacts: 'contacts',
  notifications: 'notifications',
  calendar: 'calendar',
  location: 'location',
  'media-library': 'medialibrary',
  motion: 'motion',
  reminders: 'reminders',
  siri: 'siri',
} as const satisfies Partial<Record<MobilePermissionTarget, string>>;

const REVYL_PERMISSION_VALUES = {
  grant: 'allow',
  deny: 'deny',
  reset: 'unset',
} as const satisfies Record<PermissionAction, string>;

/**
 * One Revyl session's device actions.
 *
 * Every action is one device-proxy request against the session's run, and the request bodies are
 * Revyl's own: coordinates in the platform's units (iOS points, Android pixels), `clear_first` on
 * text entry, and the session's installed app as the default launch target. Members the worker has
 * no action for are absent rather than faked, and the owner's facts refuse them before they bind.
 */
class RevylInteractor implements Interactor {
  private readonly session: RevylSession;
  /** The cancellation the command came in with, when the runner carried one. */
  private readonly signal: AbortSignal | undefined;

  constructor(session: RevylSession, signal?: AbortSignal) {
    this.session = session;
    this.signal = signal;
  }

  async open(
    app: string,
    options?: { url?: string; launchArgs?: string[] },
  ): Promise<ApplicationLaunchReport | void> {
    const target = app.trim();
    if (options?.url) {
      await this.launch(target, options.launchArgs);
      await this.workerAction('open_url', { url: options.url });
      return target ? { launchedAppBundleId: target } : undefined;
    }
    if (isDeepLinkTarget(target)) {
      await this.workerAction('open_url', { url: target });
      return;
    }
    await this.launch(target, options?.launchArgs);
    return target ? { launchedAppBundleId: target } : undefined;
  }

  /**
   * Revyl's worker launches the app the session installed when the body names none, so a blank
   * target is the honest request here rather than a guessed bundle id. That choice is recorded, since
   * it is the app `/kill_app` will end. Launch arguments have no transport: the worker starts the app
   * the way the platform does, with no process arguments.
   */
  private async launch(app: string, launchArgs?: string[]): Promise<void> {
    if (launchArgs?.length) {
      throw new AppError('UNSUPPORTED_OPERATION', 'Revyl launches an app without arguments.', {
        reason: PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
        hint: 'Open a deep link instead: open <url>.',
      });
    }
    await this.workerAction('launch', app ? { bundle_id: app } : {});
    if (app) this.session.launchedApp.bundleId = app;
  }

  /** Revyl rents the device to this session alone; there is no local app or viewer to raise. */
  async openDevice(): Promise<void> {}

  /**
   * Revyl's `/kill_app` carries no bundle id: it ends the app the session runs. So a close that names the
   * app this session launched is that request, and an unnamed close (a relaunch ending whatever runs) is
   * that request too. A close that names a different app, or names any app while this session has
   * launched none, is refused: killing the session's app would report the close of an app this runtime
   * never saw start.
   */
  async close(app: string): Promise<void> {
    const target = app.trim();
    if (target) this.requireCloseableApp(target, this.session.launchedApp.bundleId);
    await this.workerAction('kill_app');
  }

  /** Refuses a close naming an app this session cannot be ending, and names the one it would end. */
  private requireCloseableApp(target: string, sessionApp: string | undefined): void {
    if (sessionApp === undefined) {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        `This Revyl session has not launched ${target}, so it has no app to end.`,
        {
          reason: REVYL_INTERACTOR_REASONS.appNotLaunched.reason,
          command: 'close',
          requestedApp: target,
          hint: 'Close without an app name to end the app this session runs, or open the app first.',
        },
      );
    }
    if (target === sessionApp) return;
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      `Revyl ends the app this session launched (${sessionApp}), not ${target}.`,
      {
        reason: PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
        command: 'close',
        sessionApp,
        requestedApp: target,
        hint: 'Revyl has no way to name an app to `/kill_app`; end the session to stop what it runs.',
      },
    );
  }

  async tap(x: number, y: number): Promise<void> {
    await this.workerAction('tap', { x, y });
  }

  /** One fused double-tap: the worker sends both presses, so no round trip lands between them. */
  async doubleTap(x: number, y: number): Promise<void> {
    await this.workerAction('double_tap', { x, y });
  }

  async longPress(
    x: number,
    y: number,
    durationMs = DEFAULT_LONG_PRESS_DURATION_MS,
  ): Promise<void> {
    await this.workerAction('longpress', { x, y, duration_ms: durationMs });
  }

  async focus(x: number, y: number): Promise<void> {
    await this.tap(x, y);
  }

  /**
   * Revyl has no coordinate-free text injection: its `/input` action takes the field's point and
   * types there. The text-entry commands that name a point reach the device through `fill`.
   */
  type(): never {
    throw unsupported(
      'type',
      'Revyl enters text at a point; run fill <field> "text" instead of type.',
    );
  }

  /**
   * Replaces the field's text. The empty string is the clear request, and Revyl's `/clear_text`
   * action is the one action that empties a field without typing, so it rides that rather than
   * reporting success over an untouched value.
   *
   * A per-character delay is honored the way the local providers honor one: the text goes one
   * character at a time with the pause between them. Revyl's `/input` has no pacing field, so a
   * paced fill that fails partway names how much of the text already landed. The pause is canceled
   * with the command that asked for it, so a canceled fill stops at the character it reached instead
   * of waiting out the delay and typing another.
   */
  async fill(
    x: number,
    y: number,
    text: string,
    delayMs?: number,
    _options?: { allowNonHittableCoordinateFallback?: boolean },
  ): Promise<void> {
    if (text === '') {
      await this.workerAction('clear_text', { x, y });
      return;
    }
    if (!delayMs || delayMs <= 0) {
      await this.workerAction('input', { x, y, text, clear_first: true });
      return;
    }
    let dispatched = 0;
    const chars = Array.from(text);
    try {
      for (const [index, char] of chars.entries()) {
        if (this.signal?.aborted) {
          // Before the first character nothing has reached the device, which is a settled verdict.
          throw dispatched === 0
            ? discloseDispatch(this.cancellation(), 'no')
            : this.cancellation();
        }
        // Only the first character clears: the rest append to what the field already holds.
        await this.workerAction('input', { x, y, text: char, clear_first: dispatched === 0 });
        dispatched += 1;
        // The pause goes *between* characters, so the last one has none left to wait out: a caller that
        // hangs up after the whole text reached the device must not be told its fill was canceled.
        if (index === chars.length - 1) return;
        await sleep(delayMs, undefined, this.signal === undefined ? {} : { signal: this.signal });
      }
    } catch (error) {
      // A pause cut short by the command's signal rejects with the timer's own AbortError, which says
      // nothing about the fill it stopped or how far that fill got.
      throw discloseDispatchAfterSteps(this.canceledAs(error), dispatched);
    }
  }

  /**
   * One directional scroll as one drag of the planned finger path.
   *
   * The path comes from the same planner the local devices use, so the distance, the edge insets and
   * the container clamp mean the same thing here as they do locally, and the report carries the same
   * `pixels` and endpoints. Revyl's own `/swipe` is not used: it moves the finger a distance the
   * worker chooses, so `--pixels` and `--amount` would be silently dropped.
   *
   * A worker whose `health` reports `supports_explicit_drag_duration` takes `duration_ms` in the
   * `/drag` body, so `scroll --duration-ms` rides it and the report echoes it. Any other worker
   * chooses how fast the finger travels, so the flag is refused there: a drag that ran at Revyl's own
   * speed while reporting the caller's number would be a false echo.
   */
  async scroll(
    direction: ScrollDirection,
    options?: ScrollExecutionOptions,
  ): Promise<Record<string, unknown>> {
    const durationMs = options?.durationMs;
    if (durationMs !== undefined) this.requireDragDuration(durationMs);
    const screen = this.session.screen;
    if (!screen) {
      throw new AppError(
        'COMMAND_FAILED',
        'Revyl reported no screen size for this session, so the scroll distance cannot be planned.',
        {
          reason: REVYL_INTERACTOR_REASONS.viewportUnavailable.reason,
          runId: this.session.runId,
        },
      );
    }
    const plan = buildScrollGesturePlan({
      direction,
      ...(options?.amount === undefined ? {} : { amount: options.amount }),
      ...(options?.pixels === undefined ? {} : { pixels: options.pixels }),
      referenceWidth: screen.width,
      referenceHeight: screen.height,
      ...(options?.containerRect === undefined
        ? {}
        : {
            container: relativeToViewport(options.containerRect, screen),
          }),
    });
    await this.workerAction('drag', {
      start_x: plan.x1,
      start_y: plan.y1,
      end_x: plan.x2,
      end_y: plan.y2,
      ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
    });
    return {
      ...plan,
      ...(durationMs === undefined ? {} : { durationMs }),
      backend: 'revyl-device-proxy',
    };
  }

  /**
   * A one-finger fling or pan as one `/drag` from the plan's first sample to its last, over the
   * plan's duration. The fling's speed is its distance over that duration, so the drag must carry
   * `duration_ms`: a worker whose `health` does not report `supports_explicit_drag_duration` picks
   * its own speed, and the gesture is refused there rather than run as a slow swipe that reports a
   * fling. The planner has already held every sample inside the viewport.
   *
   * A straight drag keeps only the two endpoints, so a plan whose path has a corner or a held
   * stretch between them is refused rather than flattened. Split View presets are such paths and
   * also need a system edge contact, so they refuse with the Split View reason.
   */
  async performGesture(plan: GesturePlan): Promise<Record<string, unknown>> {
    if (plan.topology !== 'single') {
      throw unsupported(
        'gesture',
        'Revyl performs a one-finger fling or pan as one timed drag; it has no multi-touch action.',
      );
    }
    if (isSplitViewContactOrigin(plan.contactOrigin)) {
      throw splitViewUnavailableError('Revyl does not support Split View');
    }
    const samples = plan.pointers[0].samples;
    if (samples.length > 2) {
      throw unsupported(
        'gesture',
        'Revyl performs a gesture as one straight timed drag; it cannot follow a path with intermediate points.',
      );
    }
    if (!this.session.dragDuration) {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'This Revyl worker cannot be told how fast a drag travels, so it cannot perform a timed gesture.',
        {
          reason: PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
          command: 'gesture',
          gesture: plan.intent,
          runId: this.session.runId,
          hint: 'Use scroll, which runs the drag at the speed Revyl gives it.',
        },
      );
    }
    const start = samples[0].point;
    const end = samples.at(-1)!.point;
    const drag = {
      x1: Math.round(start.x),
      y1: Math.round(start.y),
      x2: Math.round(end.x),
      y2: Math.round(end.y),
    };
    await this.workerAction('drag', {
      start_x: drag.x1,
      start_y: drag.y1,
      end_x: drag.x2,
      end_y: drag.y2,
      duration_ms: plan.durationMs,
    });
    return { backend: 'revyl-device-proxy', ...drag, durationMs: plan.durationMs };
  }

  /** Refuses a drag duration this worker cannot honor; Revyl's `duration_ms` starts at 1. */
  private requireDragDuration(durationMs: number): void {
    if (!this.session.dragDuration) {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'This Revyl worker scrolls with one drag and cannot be told how fast the finger travels.',
        {
          reason: PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
          command: 'scroll',
          flag: '--duration-ms',
          runId: this.session.runId,
          hint: 'Scroll without --duration-ms; the drag runs at the speed Revyl gives it.',
        },
      );
    }
    if (durationMs < 1) {
      throw new AppError('INVALID_ARGS', 'Revyl drag --duration-ms must be at least 1.', {
        flag: '--duration-ms',
      });
    }
  }

  /**
   * Writes through a temporary file in the same directory and renames it into place, so a caller that
   * hangs up mid-write or a process that dies leaves either the previous screenshot or none at all, and
   * never a truncated PNG at the path the caller asked for. The name is unique per capture: two sessions
   * writing the same base name in one process must not collide on one temporary file.
   *
   * An iOS capture arrives at the simulator's native scale (3x on current iPhones). The host reports an
   * iOS simulator screenshot at the requested pixel density, 1x by default, which is also the point
   * space taps use, so the image is rescaled from the density `health`'s point size implies.
   */
  async screenshot(outPath: string, options?: ScreenshotOptions): Promise<void> {
    const png = await this.session.client.captureWorkerScreenshot(this.session.runId, this.signal);
    const directory = path.dirname(outPath);
    fs.mkdirSync(directory, { recursive: true });
    const temporaryPath = path.join(
      directory,
      `.${path.basename(outPath)}.${process.pid}.${randomUUID()}.tmp`,
    );
    try {
      await fs.promises.writeFile(
        temporaryPath,
        png,
        this.signal === undefined ? {} : { signal: this.signal },
      );
      if (this.session.platform === 'ios') {
        await normalizeRevylIosDensity(temporaryPath, this.session.screen, options?.pixelDensity);
      }
      // The capture is over once the PNG is in hand, but a caller that hung up during the write is not
      // owed the rename: the file it canceled is unlinked rather than published.
      if (this.signal?.aborted === true) throw this.cancellation();
      await fs.promises.rename(temporaryPath, outPath);
    } catch (error) {
      await fs.promises.rm(temporaryPath, { force: true }).catch(() => undefined);
      // A write the signal cut short rejects with a bare AbortError; the caller is owed the typed
      // cancellation that names the action it stopped.
      throw this.canceledAs(error);
    }
  }

  async snapshot(options?: SnapshotOptions): Promise<SnapshotRuntimeResult> {
    return await captureRevylSnapshot(
      this.session,
      createRevylSnapshotReader(this.session),
      options?.signal ?? this.signal,
    );
  }

  async back(): Promise<void> {
    await this.workerAction('back');
  }

  async home(): Promise<void> {
    await this.workerAction('go_home');
  }

  /**
   * A worker that reports `supports_precise_orientation` rotates to each side by name. Any other
   * worker rotates only to portrait and landscape-left, so the other two are refused rather than
   * reported for a side the device is not on.
   */
  async setOrientation(orientation: DeviceRotation): Promise<{ orientation: DeviceRotation }> {
    const name = this.session.preciseOrientation
      ? REVYL_ORIENTATIONS[orientation]
      : REVYL_IMPRECISE_ORIENTATIONS[orientation];
    if (name === undefined) {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        `This Revyl worker cannot rotate to ${orientation}; it rotates to portrait and landscape-left only.`,
        {
          reason: PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
          command: 'orientation',
          runId: this.session.runId,
          hint: 'Rotate to portrait or landscape-left.',
        },
      );
    }
    await this.workerAction('set_orientation', { orientation: name });
    return { orientation };
  }

  /**
   * The settings the worker has an action for. The facts admit only these, so any other name is a
   * routing bug and is refused rather than sent.
   */
  async setSetting(
    setting: string,
    state: string,
    appId?: string,
    options?: SettingOptions,
  ): Promise<Record<string, unknown> | void> {
    if (DEVICE_CREDENTIAL_REFUSED_SETTINGS.has(setting)) this.refuseDeviceCredential(setting);
    switch (setting) {
      case 'appearance':
        return await this.setAppearance(parseAppearanceAction(state));
      case 'location':
        return await this.setLocation(state, options);
      case 'permission':
        return await this.setPermission(state, this.settingsApp(setting, appId), options);
      case 'clear-app-state':
        await this.workerAction('clear_app_state', {
          bundle_id: this.settingsApp(setting, appId),
        });
        return;
      case 'reset-keychain':
        await this.workerAction('clear_keychain', {});
        return;
    }
    throw unsupported('settings', `Revyl does not expose the ${setting} setting.`);
  }

  private async setAppearance(
    action: 'light' | 'dark' | 'toggle',
  ): Promise<{ appearance: 'light' | 'dark' }> {
    let appearance: 'light' | 'dark';
    if (action === 'toggle') {
      const current = await this.workerAction('appearance');
      if (current.appearance !== 'light' && current.appearance !== 'dark') {
        throw new AppError('COMMAND_FAILED', 'Revyl did not report the current appearance.', {
          reason: REVYL_INTERACTOR_REASONS.invalidResponse.reason,
          runId: this.session.runId,
        });
      }
      appearance = current.appearance === 'dark' ? 'light' : 'dark';
    } else {
      appearance = action;
    }
    await this.workerAction('set_appearance', { appearance });
    return { appearance };
  }

  /**
   * `/set_location` moves the device's own coordinates. On Android, `on` switches location services
   * on, and Revyl starts every Android device with them on, so it is answered without a request. On
   * iOS, `on|off` is the session app's location grant, which this does not set, so it is refused
   * like Android's `off`.
   */
  private async setLocation(
    state: string,
    options: SettingOptions | undefined,
  ): Promise<{ latitude: number; longitude: number } | void> {
    const latitude = options?.latitude;
    const longitude = options?.longitude;
    if (
      state === 'on' &&
      this.session.platform === 'android' &&
      latitude === undefined &&
      longitude === undefined
    )
      return;
    if (latitude === undefined || longitude === undefined) {
      throw unsupported(
        'settings',
        `Revyl sets a location fix with set <lat> <lon>; it cannot switch location services ${state}.`,
      );
    }
    await this.workerAction('set_location', { latitude, longitude });
    return { latitude, longitude };
  }

  /**
   * Revyl scopes a device credential to driving its own session and refuses these device-proxy
   * actions for it, so an attached session refuses them before any request instead of reporting
   * Revyl's 403 as a rejected key.
   */
  private refuseDeviceCredential(setting: string): void {
    if (this.session.credential !== 'device') return;
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      `Revyl does not run settings ${setting} on a session attached with a device credential.`,
      {
        reason: REVYL_INTERACTOR_REASONS.deviceCredentialLimit.reason,
        command: 'settings',
        runId: this.session.runId,
        hint: 'The credential is valid; Revyl allows this action only for an account credential.',
      },
    );
  }

  private async setPermission(
    state: string,
    bundleId: string,
    options: SettingOptions | undefined,
  ): Promise<Record<string, unknown>> {
    const action = parsePermissionAction(state);
    const target = parsePermissionTarget(options?.permissionTarget);
    if (options?.permissionMode !== undefined) {
      throw unsupported('settings', 'Revyl does not take a permission mode such as limited.');
    }
    if (!Object.hasOwn(REVYL_PERMISSIONS, target)) {
      throw unsupported('settings', `Revyl has no permission named ${target}.`);
    }
    const permission = REVYL_PERMISSIONS[target as keyof typeof REVYL_PERMISSIONS];
    await this.workerAction('set_permissions', {
      bundle_id: bundleId,
      permissions: { [permission]: REVYL_PERMISSION_VALUES[action] },
    });
    return { app: bundleId, permission: target, action };
  }

  /** The app a setting names, else the one this session launched; the worker needs a bundle id. */
  private settingsApp(setting: string, appId: string | undefined): string {
    const app = appId?.trim() || this.session.launchedApp.bundleId;
    if (app) return app;
    throw new AppError('INVALID_ARGS', `The ${setting} setting needs an app.`, {
      reason: REVYL_INTERACTOR_REASONS.appNotLaunched.reason,
      command: 'settings',
      hint: 'Pass --app, or open the app first.',
    });
  }

  /**
   * The typed cancellation for this command's signal, caused by whatever the interrupted wait rejected
   * with. The device-proxy path reports its own cancellations; this covers the waits in between, whose
   * timer rejects with a bare AbortError that says nothing about the fill it stopped.
   */
  private cancellation(cause?: unknown): AppError {
    return new AppError(
      'COMMAND_FAILED',
      'The Revyl action was canceled before it finished.',
      { reason: REQUEST_CANCELED_REASONS.canceled.reason, runId: this.session.runId },
      cause ?? this.signal?.reason,
    );
  }

  /** A failure that arrived while the command's signal was aborted becomes that cancellation. */
  private canceledAs(error: unknown): unknown {
    if (!this.signal?.aborted || error instanceof AppError) return error;
    return this.cancellation(error);
  }

  /** Sends one device-proxy action and reports a refusal the worker returned inside a 200 body. */
  private workerAction(
    action: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.session.client.workerAction(this.session.runId, action, body, this.signal);
  }
}

export function createRevylInteractor(session: RevylSession, signal?: AbortSignal): Interactor {
  return new RevylInteractor(session, signal);
}

/** Rescales an iOS capture from the density its point size implies to the one the caller asked for. */
async function normalizeRevylIosDensity(
  file: string,
  screen: { width: number; height: number } | undefined,
  pixelDensity: number | undefined,
): Promise<void> {
  // The host reports the requested density for every iOS simulator capture, so an image whose source
  // density is unknown cannot be published under that claim.
  if (screen === undefined) {
    throw new AppError(
      'COMMAND_FAILED',
      'Revyl reported no screen size for this session, so the screenshot density cannot be known.',
      { reason: REVYL_INTERACTOR_REASONS.viewportUnavailable.reason },
    );
  }
  const [{ readPngSize }, { resizePngFile }, { computeDensityScaledScreenshotSize }] =
    await Promise.all([
      import('@agent-device/capture-kit/png-size'),
      import('@agent-device/capture-kit/png-resize'),
      import('@agent-device/capture-kit/screenshot-density'),
    ]);
  const size = await readPngSize(file);
  // The longer sides match whichever way the app has rotated its interface since `health` was read.
  const sourceDensity = Math.max(size.width, size.height) / Math.max(screen.width, screen.height);
  const target = computeDensityScaledScreenshotSize(size, sourceDensity, pixelDensity);
  if (target) await resizePngFile(file, target.width, target.height);
}

/** The plan works in a zero-origin box; a snapshot container's rect is in the same space here. */
function relativeToViewport(
  rect: { x: number; y: number; width: number; height: number },
  screen: { width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const width = Math.min(rect.width, screen.width);
  const height = Math.min(rect.height, screen.height);
  return {
    x: Math.max(0, Math.min(rect.x, screen.width - width)),
    y: Math.max(0, Math.min(rect.y, screen.height - height)),
    width,
    height,
  };
}

function unsupported(command: string, message: string): AppError {
  return new AppError('UNSUPPORTED_OPERATION', message, {
    reason: PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
    command,
  });
}
