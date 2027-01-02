import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import type { AppCloseOptions } from '@agent-device/contracts/client';
import { SESSION_SURFACES } from '@agent-device/contracts/session';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import { assertResolvedAppsFilter } from '@agent-device/contracts/device';
import {
  booleanField,
  booleanSchema,
  enumField,
  integerField,
  jsonSchemaField,
  leaseDeviceSpecFields,
  optionField,
  postGestureStabilizationFields,
  stringArrayField,
  stringField,
  stringSchema,
} from '../command-input.ts';
import {
  commonInputFromFlags,
  direct,
  request,
  leaseDeviceSpecInputFromFlags,
  optionalString,
} from '../cli-grammar/common.ts';
import type { CliReader, CommandInput, DaemonWriter } from '../cli-grammar/types.ts';
import {
  LEASE_DEVICE_SPEC_FLAGS,
  METRO_RELOAD_FLAGS,
} from '@agent-device/command-registry/flag-groups';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';
import { withCommandRuntimeHints } from '../runtime-hints.ts';

const appsCommandMetadata = defineFieldCommandMetadata(
  'apps',
  'List the apps installed on the selected device. The appsFilter input includes or excludes system and OEM apps.',
  {
    appsFilter: enumField(
      ['user-installed', 'all'],
      'Restrict the listing to user-installed apps, or include system and OEM apps.',
    ),
  },
);

const openCommandMetadata = defineFieldCommandMetadata(
  'open',
  'Boot the selected device when needed, then open an app, deep link, or URL in a session. With a known app, start with open: an open with an app, URL, or surface returns the initial interactive snapshot with refs (or initialSnapshotError: see warning); set snapshot false to skip it. An open with no target sets up the device and session and captures nothing. Do not probe with devices or apps first; list them only for an unknown app id, and never guess one. The app or URL inputs select the foreground automation target. Remote daemons refuse file: URLs in open targets and launch URLs with reason REMOTE_HOST_INPUT_DENIED. Local web content is supported over HTTP(S).',
  {
    app: stringField('App name, bundle id, package, or URL.'),
    url: stringField('Optional URL passed with an app shell.'),
    surface: enumField(
      SESSION_SURFACES,
      'Presentation surface to open: iOS supports app or springboard; macOS supports app, frontmost-app, desktop, or menubar; Linux supports app, desktop, or frontmost-app.',
    ),
    activity: stringField('Android activity name.'),
    launchConsole: stringField(
      'File path on the daemon host for the stdout and stderr of the initial app launch. Local or Limrun iOS simulator direct app launches only; not for URL opens.',
    ),
    launchArgs: stringArrayField(
      'Launch arguments (relaunches iOS simulator apps; HarmonyOS: [A-Za-z0-9_@%+=:,./-]+).',
    ),
    relaunch: booleanField('Force relaunch.'),
    timeoutMs: integerField(
      'Startup budget in milliseconds. Bounds the Simulator boot wait, so a never-booted Simulator can finish its first-boot migration; omit for the default startup behavior.',
      { min: 1 },
    ),
    waitMs: optionField('waitMs'),
    snapshot: optionField('snapshot'),
    saveScript: jsonSchemaField<boolean | string>({
      oneOf: [booleanSchema(), stringSchema()],
    }),
    force: booleanField(
      'Overwrite an existing --save-script target instead of refusing (alias: --overwrite).',
    ),
    testIme: booleanField(
      'Activate the headless Android test IME for deterministic Unicode text entry (default on for emulators; opt-in on real devices).',
    ),
    noRecord: booleanField('Do not record this action.'),
    metroHost: stringField('Metro host. Overrides local forwarding.'),
    metroReverse: booleanField('False for manual routing.'),
    metroPort: integerField(
      'Port alone verifies this project and forwards on Android ADB or Limrun iOS.',
      {
        min: 1,
        max: 65535,
      },
    ),
    bundleUrl: stringField('Bundle URL for this app.'),
    launchUrl: stringField('Launch URL. Does not select the reload server.'),
    ...postGestureStabilizationFields(),
    ...leaseDeviceSpecFields(),
  },
);

const closeCommandMetadata = defineFieldCommandMetadata(
  'close',
  "Close the named app, or close the active session app when app is omitted. A session app that a first snapshot attached to, because it was already on screen, keeps running on a plain close. Naming that app still closes it, and after a successful open of it a plain close closes it again. On Android ADB, closing an app force-stops it and can cancel its alarms, even if it was already running. Pass keepApp to end the session without stopping the app, or run open without an app and then a plain close. An APKSim app that another process launched keeps running, also when it is named. When this session's open booted a local simulator or emulator, close stops it too, leaving the device as the session found it; a device that was already running keeps running. For an Apple simulator, the proof that open booted it is that open's own boot step performed the boot; when something else booted it first, plain close leaves the simulator running and warns with boot-owner-unverified. When the emulator process its own open launched is gone or cannot be verified, plain close leaves the emulator running and warns. Pass shutdown to explicitly stop a local simulator or emulator regardless of boot ownership. A daemon whose policy denies device-shutdown skips the implicit stop on plain close, which succeeds with a warning that the local device stays running. Explicit close with shutdown fails with UNAUTHORIZED and details.reason DAEMON_POLICY_DENIED. After am force-stop on Android ADB, close checks that the app has left the foreground before and after waiting for the stopped processes to exit. Each of these three waits has its own 10s limit. If a wait expires, close fails with android-app-close-timeout. A new background process that Android starts afterwards does not fail it. For foreground timeouts, JSON details include foregroundObservations and initialProcessCount; the android_close_foreground_fence request diagnostic retains the last five probe results and timings, including when a probe throws. It fails with android-process-probe-unavailable when adb pidof cannot list the app processes; if that happens before the force-stop, the app keeps running. Plain close can still end a local Android session and release its claim if adb returns a valid device list that omits the session’s serial, even if the list is empty. If close cannot confirm its remaining cleanup on a session that holds a device claim, the session and its claim stay. A repeated close retries cleanup with the same options, except that save-script must be omitted after publication.",
  {
    app: stringField('Optional app to close.'),
    shutdown: booleanField(
      'Shutdown the session/device where supported, even one this session did not boot.',
    ),
    keepApp: booleanField(
      'End the session without stopping the app. The app runs only as long as its device; a cloud device can end with the session.',
    ),
    saveScript: jsonSchemaField<boolean | string>({
      oneOf: [booleanSchema(), stringSchema()],
    }),
    force: booleanField(
      'Overwrite an existing --save-script target instead of refusing (alias: --overwrite).',
    ),
  },
);

const appsCliSchema = {
  allowedFlags: ['appsFilter'],
} as const satisfies CommandSchemaOverride;

const openCliSchema = {
  positionalArgs: ['appOrUrl?', 'url?'],
  allowedFlags: [
    'activity',
    'launchConsole',
    'launchArgs',
    'testIme',
    'saveScript',
    'force',
    'noRecord',
    'relaunch',
    'snapshot',
    'timeoutMs',
    'waitMs',
    'surface',
    ...METRO_RELOAD_FLAGS,
    'metroReverse',
    'launchUrl',
    'postGestureStabilization',
    ...LEASE_DEVICE_SPEC_FLAGS,
  ],
  flagDescriptionOverrides: {
    force: 'Overwrite an existing --save-script target instead of refusing',
  },
} as const satisfies CommandSchemaOverride;

const closeCliSchema = {
  positionalArgs: ['app?'],
  allowedFlags: ['saveScript', 'force', 'shutdown', 'keepApp'],
  flagDescriptionOverrides: {
    force: 'Overwrite an existing --save-script target instead of refusing',
  },
} as const satisfies CommandSchemaOverride;

const appsCliReader: CliReader = (_positionals, flags) => ({
  ...commonInputFromFlags(flags),
  appsFilter: assertResolvedAppsFilter(flags.appsFilter),
});

const openCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  app: positionals[0],
  url: positionals[1],
  surface: flags.surface,
  activity: flags.activity,
  launchConsole: flags.launchConsole,
  launchArgs: flags.launchArgs,
  relaunch: flags.relaunch,
  snapshot: flags.snapshot,
  timeoutMs: flags.timeoutMs,
  waitMs: flags.waitMs,
  saveScript: flags.saveScript,
  force: flags.force,
  testIme: flags.testIme,
  noRecord: flags.noRecord,
  metroHost: flags.metroHost,
  metroPort: flags.metroPort,
  metroReverse: flags.metroReverse,
  bundleUrl: flags.bundleUrl,
  launchUrl: flags.launchUrl,
  postGestureStabilization: flags.postGestureStabilization,
  ...leaseDeviceSpecInputFromFlags(flags),
});

const closeCliReader: CliReader = (positionals, flags) => ({
  ...commonInputFromFlags(flags),
  app: positionals[0],
  shutdown: flags.shutdown,
  keepApp: flags.keepApp,
  saveScript: flags.saveScript,
  force: flags.force,
});

const appsDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.apps);
const openDaemonWriter: DaemonWriter = (input) =>
  request(PUBLIC_COMMANDS.open, openPositionals(input), withCommandRuntimeHints(input));
const closeDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.close, (input) =>
  optionalString(input.app),
);

export const appsCommandFacet = defineCommandFacet({
  name: 'apps',
  effect: 'write',
  text: {
    summary: 'List installed apps or deferred provider app assets',
    searchHint: 'bundle id package',
    cliDetail:
      'Before provider allocation, lists uploaded app assets when the selected provider exposes a catalog. On a live device, defaults to user-installed apps; use --all to include system/OEM apps.',
  },
  metadata: appsCommandMetadata,
  run: (client, input) => client.apps.list(input),
  cliSchema: appsCliSchema,
  cliReader: appsCliReader,
  daemonWriter: appsDaemonWriter,
});

export const openCommandFacet = defineCommandFacet({
  name: 'open',
  effect: 'destructive',
  text: {
    summary: 'Open an app, deep link or URL, save replays',
    searchHint: 'relaunch',
    cliDetail:
      "Failed initial snapshots leave the session open. When the app exited, a failed snapshot, or an Android snapshot without the app in front, reports initialSnapshotError.details.reason app_exited_after_launch. Android 11 or later confirms the exit from its exit records, also while its crash dialog is open. Behind that dialog, a crash before the first activity starts is confirmed only without --launch-args. Follow any diagnostic command in the warning. Otherwise retry snapshot -i. Use --platform android --serial apksim:<instance> to run a trusted APK or installed package on the daemon host with the experimental Android CLI simulator (ANDROID_CLI_APKSIM=1). Remote daemons and leased sessions reject APKSim requests. If another process already runs that package on the instance, a plain open attaches without a restart, and close leaves the app running. Attach before you open a link in it. An app that another agent-device daemon launched returns DEVICE_IN_USE. Launches are headless by default. Use --launch-args=--window for a window. APKSim reads intent extras from --launch-args, one word per flag: --launch-args=--es --launch-args=route --launch-args=settings passes the string extra route=settings. It reads --es KEY VALUE, --ez KEY true|false and --ei KEY INT32. An extra with a missing key or value, or a value of the wrong type, returns INVALID_ARGS. Other extra types return UNSUPPORTED_OPERATION. APKSim opens a URL only in the app: use open <package> <url>, or open <url> after the app is open. If the app has no activity for the URL, open fails with reason android_apksim_link_not_opened. Intent extras cannot be combined with a URL. Use --platform to bind URL/deep-link opens to the target platform. On Android, open <package> starts the activity Android's launch intent names (INFO, else the first LAUNCHER activity; TV reads LEANBACK_LAUNCHER first), not the app chooser. The result names the app's other launcher activities in otherLauncherActivities; open one with --activity. On a device that cannot list activities (Android 6), open launches the package and Android picks. For local or Limrun iOS simulator initial stdout/stderr, put --launch-console <path> on this open command, for example agent-device open \"Agent Device Tester\" --platform ios --launch-console artifacts/launch-console.log. Expo Go/dev-client shells accept host + URL, for example agent-device open \"Expo Go\" exp://127.0.0.1:8081 --platform ios. iOS supports --surface app|springboard (SpringBoard targets the Home Screen and system UI without launching an app). macOS also supports --surface app|frontmost-app|desktop|menubar. Start Metro in the project directory, then run open <app> --metro-port 8085 there. It verifies /status and the project root, then forwards localhost:8085 on Android ADB or Limrun iOS until close or disconnect. --no-metro-reverse keeps localhost and verification but leaves the route to you. An explicit --metro-host or --bundle-url skips Metro verification and forwarding. Android still reverses a localhost URL unless --no-metro-reverse covers its port. --metro-host/--metro-port/--bundle-url choose the app's Metro server and save that address for later metro reload calls in the same session. A fresh open without Metro hints clears an older same-name binding; close also clears it. --launch-url supplies the app's launch URL; it does not select the reload server. A later open without these flags applies the hints and launch URL again only when it opens the same app; it opens another app without them. An open that passes hints for another app also removes the earlier hints from the app an earlier open applied them to. On Android with local Metro or on an iOS simulator without --launch-url, open connects a detected Expo development client through its expo-development-client URL, with disableAutoLaunch=1 so the dev menu stays closed at launch; Expo also saves that as the app's show-at-launch setting. The app must declare a single exp+<slug> scheme that no other installed app owns. If detection is inconclusive, the app opens normally. Bare React Native apps receive their server settings before launch. When Android run-as cannot drop privileges for any app, open can create or reuse an active default-port forward with --metro-port 8081. Later opens in the same session can reuse that forward without repeating the flag. In both cases data.metroPreferencesNotWritten reports the skipped write. Other ports fail with reason android_run_as_unavailable. On an iOS simulator, when a launch URL raises an \"Open in <App>?\" prompt that keeps open from seeing the app, open accepts it if the URL scheme belongs to the session app (data.launchConfirmation: \"accepted\"). The launch URL is the one from --launch-url, from open <app> <url>, or from open <url> on a session where an earlier open named the app; open <url> leaves the prompt for alert accept with its open label as label (read the labels with alert get; alert accept alone ranks English labels only) when no earlier open named an app, even if an earlier URL open or a snapshot attach bound the session's app. The URL-owner lookup gets at most the time left in the open request, and the first press of Open keeps its full runner watchdog. Open is tapped only while the alert is still the launch confirmation; when another alert has replaced it, nothing is tapped and open reports launchConfirmationReason alert-unrecognized; if the scheme belongs to another installed app, the prompt stays on screen and open fails with details.reason launch_confirmation_foreign_app; if the scheme owner cannot be resolved because no single installed app owns it or the lookup failed, the prompt stays on screen and open returns with data.launchConfirmation: \"unanswered\", launchConfirmationReason url-owner-unresolved, and a warning; a prompt that is seen but not recognized is reported the same way with launchConfirmationReason alert-unrecognized and its own warning; for url-owner-unresolved, answer the prompt with alert accept and its open label as label; for alert-unrecognized, read the alert with alert get first, because it can be the app's own alert (such as a permission prompt) rather than the launch confirmation, and answer with alert accept and its open label as label only when it is the launch confirmation; when agent-device cannot read whether a prompt is up at all (the alert read, the accept, or the runner itself failed, including after a re-hand of the URL), open stays green, reports no launchConfirmation plus data.launchConfirmationProbeFailure naming the failed step (alert-read, alert-accept, or runner), and appends a warning that says to check with alert get. In native-only iOS Simulator mode, an unreadable launch prompt reports launchConfirmationProbeFailure unsupported. Check the Simulator before retrying. With a runner, the prompt is read whenever open cannot see the app afterwards, including on a slow host where the app's target discovery fails on its own deadline. When an accept leaves the app provably not running, open hands the same URL over once more and reads again; still not running, it fails with details.reason launch_confirmation_unanswered. When the runner reports its main-thread timeout for the accept and the prompt is still up, open presses Open again, but only when the time the open request has left covers a whole press and the read that checks it. A recognized prompt still visible after a failed accept, or once that time is gone, also fails with this reason, even if the app is running behind it; answer it with alert accept or alert dismiss and the button label as label. A simulator openurl that CoreSimulator never answers fails within 20s with details.reason ios-simulator-openurl-timeout. On a tvOS Simulator, if no prompt appears, open fails with launch_confirmation_unanswered when the target stays stopped. An inconclusive state read warns with launchConfirmationProbeFailure and skips the initial snapshot. The prompt is recognized by the OS's own wording of its title and buttons in the Simulator's preferred languages; when the runner cannot read that wording, the prompt stays on screen as alert-unrecognized. A prompt that appears after open has already seen the app is not answered; use alert accept with its open label as label. A device another session is holding refuses at once; add --wait <ms> to block up to that budget for it and only then fail with DEVICE_IN_USE naming the owning session. An open that fails after a stopped Android emulator it launched settles that launch only once discovery named the emulator's serial: the failed open then attempts the stop within 3s and reports the outcome; after the emulator was booted, read error.details.failedOpenEmulatorCleanup (stopped, kept_running, not_confirmed) and failedOpenEmulatorCleanupReason for what happened (daemon-policy-denied, or device-in-use when another session or claim took it or was taking it). Before the emulator is ready, the reason for the failure decides. A boot that ran out --timeout leaves the emulator booting. A failure after discovery named the emulator cleans up the launch best-effort: cleanup checks other sessions and claims under the device's claim lock before it signals anything, so a launch another client took is left running; the android_emulator_launch_stop diagnostic records any cleanup that kept the launch, could not confirm the stop, or could not read ownership. A failure or cancellation before discovery named the serial keeps the launch running — there is no ownership to check — and the android_emulator_launch_stop_deferred diagnostic records the deferral. That emulator outlives this failed request, which keeps no session for it, so the request's close cannot stop it — and another client may have claimed the device in the meantime. After checking that no other session or claim holds it, stop it manually from its emulator window or by its serial, which devices lists once the emulator is visible (#5759). A failed or uncertain cleanup leaves the emulator running rather than risking a process that is not the launch. A daemon policy that denies device-shutdown leaves the launched emulator running. An emulator that was already running is never stopped. If a running Android device selected for a new session disappears or stays offline before open can use it, open returns DEVICE_NOT_FOUND. Open also returns DEVICE_NOT_FOUND if ADB reports a missing target serial during app lookup, relaunch, or launch. Check adb devices before retrying. On HarmonyOS, open reads the foreground app for up to 5s after dispatch. When the launched app never holds it, open succeeds with a warning that names open-not-foreground with the app that held the foreground, or that no mission is foreground; unlock and run the open again. When every read in that budget fails, the warning says the probe could not read the device and claims nothing about the app; check the connection.",
    mcpDetail:
      "metroHost, metroPort, and bundleUrl choose the app's Metro server and save its address for later reloads. launchUrl selects the app's launch URL and does not select the reload server. A later open without hints applies them again only when it opens the same app; it opens another app without them. An open that passes hints for another app also removes the earlier hints from the app an earlier open applied them to. A fresh open without Metro hints clears an older same-name binding; close also clears it.",
  },
  metadata: openCommandMetadata,
  run: (client, input) => client.apps.open(withCommandRuntimeHints(input)),
  cliSchema: openCliSchema,
  cliReader: openCliReader,
  daemonWriter: openDaemonWriter,
});

export const closeCommandFacet = defineCommandFacet({
  name: 'close',
  effect: 'destructive',
  text: {
    summary: 'Close an app or end the session',
    searchHint: 'quit',
  },
  metadata: closeCommandMetadata,
  run: (client, input) =>
    input.app ? client.apps.close(input) : client.sessions.close(withoutApp(input)),
  cliSchema: closeCliSchema,
  cliReader: closeCliReader,
  daemonWriter: closeDaemonWriter,
});

function withoutApp(input: AppCloseOptions & { shutdown?: boolean }): {
  shutdown?: boolean;
  keepApp?: boolean;
} {
  const { app: _app, ...rest } = input;
  return rest;
}

function openPositionals(input: CommandInput): string[] {
  if (!input.app) return [];
  return input.url ? [input.app, input.url] : [input.app];
}
