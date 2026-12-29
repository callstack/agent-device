import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import type { CaptureScreenshotOptions } from '@agent-device/contracts/client';
import { SESSION_SURFACES } from '@agent-device/contracts/session';
import {
  RETIRED_SCREENSHOT_MAX_SIZE,
  SCREENSHOT_CAPTURE_BACKENDS,
  SCREENSHOT_COMMAND_FLAG_KEYS,
  SCREENSHOT_SCALE_LIMITS,
  SCREENSHOT_SCREEN_MASKS,
  screenshotFlagsFromPublicOptions,
  screenshotOptionsFromFlags,
  validateNoRetiredScreenshotMaxSize,
  validateScreenshotScale,
} from '@agent-device/contracts/capture';
import { AppError } from '@agent-device/kernel/errors';
import {
  booleanField,
  enumField,
  integerField,
  numberField,
  retiredField,
  stringField,
} from '../command-input.ts';
import { commonInputFromFlags, optionalString, request } from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';
import { optionalString as readOptionalString } from '../input-readers.ts';

const SCREENSHOT_COMMAND_NAME = 'screenshot';

const screenshotCommandDescription =
  'Capture a screenshot of the active app or web session. Input fields control capture scope, density, size, and annotations. Use it for visual evidence, or when a snapshot warns that the accessibility tree is sparse: read the image, then press by coordinates. A screenshot alone does not verify a result.';

/**
 * `--out` is the flag an agent reaches for on this command, and the structured
 * spelling of that flag used to exist nowhere: a batch step's `{"out":...}`
 * reached the field projection, which reads `path`, and the value was dropped
 * without a trace. The `out` key is a second spelling of `path` — read by the
 * `path` field the way the common table reads `target` through `deviceTarget`,
 * and declared `alias` so model-facing schemas keep advertising one key.
 */
const screenshotPathField = stringField(
  'Output path. Omit it to let the command choose a filename: open the path the response returns, or pass a filename when you need a fixed destination.',
);

function readScreenshotOutputPath(record: Record<string, unknown>): string | undefined {
  const path = readOptionalString(record, 'path');
  const out = readOptionalString(record, 'out');
  if (path !== undefined && out !== undefined && path !== out) {
    throw new AppError('INVALID_ARGS', 'Expected out to match path when both are set.');
  }
  return path ?? out;
}

const screenshotCommandMetadata = defineFieldCommandMetadata(
  SCREENSHOT_COMMAND_NAME,
  screenshotCommandDescription,
  {
    path: { ...screenshotPathField, read: readScreenshotOutputPath },
    out: {
      ...stringField('Alias for path.'),
      audience: { kind: 'alias', of: 'path' },
      read: () => undefined,
    },
    cropOn: stringField(
      'Selector expression; the capture is cropped to the frame the selector resolves on the same screen.',
    ),
    overlayRefs: booleanField(),
    pixelDensity: integerField(
      'Output screenshot pixel density in pixels per logical point. iOS-family simulators only; other targets refuse it.',
      { min: 1 },
    ),
    screenMask: enumField(
      SCREENSHOT_SCREEN_MASKS,
      'Fill the iOS simulator screen outline with black for this capture. Requires simctl; omit for the default image.',
    ),
    fullscreen: booleanField(),
    scale: numberField('Screenshot scale factor.', SCREENSHOT_SCALE_LIMITS),
    maxSize: retiredField(RETIRED_SCREENSHOT_MAX_SIZE.migration.screenshot),
    stabilize: booleanField(),
    normalizeStatusBar: booleanField(),
    captureBackend: enumField(
      SCREENSHOT_CAPTURE_BACKENDS,
      'Capture through the XCTest runner to leave out the simulator-drawn Dynamic Island. Local Apple targets only. Unavailable for provider sessions, helper-captured macOS surfaces and requests with pixelDensity, screenMask or normalizeStatusBar.',
    ),
    surface: enumField(SESSION_SURFACES),
  },
);

const screenshotCliSchema = {
  positionalArgs: ['path?'],
  allowedFlags: SCREENSHOT_COMMAND_FLAG_KEYS,
} as const;

export const screenshotCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  path: positionals[0] ?? flags.out,
  ...screenshotOptionsFromFlags(flags),
});

export const screenshotDaemonWriter: DaemonWriter = (input) => {
  validateNoRetiredScreenshotMaxSize('screenshot', input);
  validateScreenshotScale(input as CaptureScreenshotOptions);
  return request(PUBLIC_COMMANDS.screenshot, optionalString(input.path), {
    ...input,
    ...screenshotFlagsFromPublicOptions(input as CaptureScreenshotOptions),
  });
};

export const screenshotCommandFacet = defineCommandFacet({
  name: SCREENSHOT_COMMAND_NAME,
  effect: 'write',
  text: {
    summary: 'Capture a screenshot',
    searchHint: 'picture screen png',
    cliDetail:
      "Web defaults to the viewport; use --fullscreen, --full, or -f for the entire page. iOS simulators default to 1x logical-point output. Use --pixel-density for another density. The result can report simulatorCaptureSource (display, simctl or xctest). A live display capture includes the visible Dynamic Island. After an action that animates the screen, use --settle on the action or wait for the target with wait before capturing. For repeatable comparisons use --normalize-status-bar on both images. Use --screen-mask black to fill the iOS simulator screen outline, including rounded corners, with black for this capture. It requires simctl: physical devices, tvOS and visionOS simulators, other platforms, provider captures and XCTest runner captures are refused. A masked capture fails if simctl fails instead of falling back to an unmasked runner capture. macOS app sessions default to the app window; use --fullscreen for full desktop, --scale to downscale, --crop-on <selector> to crop the capture to the frame the selector resolves on the same screen (currently iOS simulators, Android emulators, CoreDevice physical iPhones, and Samsung Tizen and LG webOS TV apps), --overlay-refs to label image targets (run snapshot -i for current press refs), --normalize-status-bar for deterministic iOS simulator or Android chrome. Physical iPhone crop verification covers portrait CoreDevice/devicectl captures only. XCTest, runner fallback, and physical iPad crops are refused; landscape iPhone crop is unverified. Android captures immediately by default; --normalize-status-bar also waits for transient UI to fade, and --no-stabilize keeps capture immediate. With the native macOS backend, the front window is the app's frontmost visible, nonempty normal-level (layer-0) window on the current Space: floating palettes and app-modal alerts at window level 8 are skipped, as is the small indicator window macOS adds in front of a window that a screen-sharing stream captures, and a sheet is captured as its own window. On macOS, any --surface other than app (desktop, menubar, frontmost-app) always captures the main display and refuses an explicit --fullscreen. On single-display iOS simulators and Android devices, the result reports displayRotation, the rotation the display rendered the capture in, when the device returns a reading in time; otherwise the field is absent. On iOS simulators a screenshot waits for that simulator's status bar to be free, and a request its caller cancelled while it waits reports the cancellation instead of capturing.",
  },
  metadata: screenshotCommandMetadata,
  run: (client, input) => client.capture.screenshot(input),
  cliSchema: screenshotCliSchema,
  cliReader: screenshotCliReader,
  daemonWriter: screenshotDaemonWriter,
});
