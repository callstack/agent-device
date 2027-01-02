import {
  AWS_DEVICE_FARM,
  BROWSERSTACK,
  LIMRUN,
  getProviderPluginDeclaration,
} from '@agent-device/contracts/provider-plugin-catalog';
import {
  getReplayPluginInstallation,
  getOptionalPlatformPluginDeclaration,
  MACOS_PLATFORM_PLUGIN_DECLARATION,
  pluginInstallCommand,
} from '@agent-device/contracts/plugin-installation';
import { gestureHelpTopic } from './cli-help-gestures.ts';
import { selectorsHelpTopic } from './cli-help-selectors.ts';
import { listCliCommandNames } from '@agent-device/command-registry/catalog';
import {
  getReplayBackendDeclaration,
  replayPluginInstallHelp,
} from '@agent-device/replay-port/replay-backend-declarations';
import { normalizeCliCommandAlias } from '@agent-device/command-registry/cli-command-aliases';
import { helpBody } from '@agent-device/command-registry/command-text';
import { getCliCommandSchema, getCommandSchema } from '@agent-device/command-surface';
import type { CommandSchema } from '@agent-device/command-registry/command-schema';
import {
  DEVICE_SELECTION_FLAG_KEYS,
  GLOBAL_FLAG_KEYS,
} from '@agent-device/command-registry/flag-groups';
import type { FlagDefinition } from '@agent-device/command-registry/flag-types';
import { buildCommandUsage, commandHelpFlags, listHelpFlags } from './usage.ts';
import { readVersion } from '@agent-device/host-kit/version';
import {
  debuggingHelpTopics,
  manualQaHelpTopics,
  qaReportHelpTopics,
  WAIT_FAILURE_CONTRACT,
} from './cli-help-workflows.ts';
import { renderCliHelpOverview } from './cli-help-overview.ts';
import { foldableHelpTopic } from './cli-help-foldable.ts';
import { iosSystemUiHelpTopic } from './cli-help-ios-system-ui.ts';
import { reactNativeHelpTopic } from './cli-help-react-native.ts';
import { renderTvPluginFlows } from './cli-help-tv.ts';
import { providerPluginHelp, providerPluginInstallCommand } from '../provider-plugin-catalog.ts';

const CONFIGURATION_LINES = [
  'Default config files: ~/.agent-device/config.json (or <AGENT_DEVICE_HOME>/config.json), ./agent-device.json (project-safe defaults only).',
  'Use --config <path> or AGENT_DEVICE_CONFIG for explicit connection/provider defaults; project config cannot select endpoints or credentials.',
  'Omit a numeric config key to use its default. A blank string is invalid.',
  'Pin device selection with { "devicePin": { "platform": "ios", "device": "iPad Pro" } } in config. Conflicts name the config file. Edit or remove the pin there to target another device.',
] as const;

const ENVIRONMENT_LINES = [
  { label: 'AGENT_DEVICE_SESSION', description: 'Explicit session name' },
  { label: 'AGENT_DEVICE_PLATFORM', description: 'Default platform binding' },
  {
    label: 'AGENT_DEVICE_SCREENSHOT_SCALE',
    description: 'Default screenshot scale factor',
  },
  { label: 'AGENT_DEVICE_SESSION_LOCK', description: 'Bound-session conflict mode' },
  { label: 'AGENT_DEVICE_DAEMON_BASE_URL', description: 'Connect to remote daemon' },
  {
    label: 'AGENT_DEVICE_DAEMON_AUTH_TOKEN',
    description: 'Remote daemon service/API token',
  },
  {
    label: 'AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS',
    description: 'Local daemon startup ceiling (default 120000)',
  },
  {
    label: 'AGENT_DEVICE_CLOUD_BASE_URL',
    description: 'Cloud API origin for CLI sign-in and sessions',
  },
] as const;

const EXAMPLE_LINES = [
  'agent-device open Settings --platform ios',
  'agent-device open https://example.com --platform web',
  'agent-device snapshot -i',
  'agent-device fill @e3 "test@example.com"',
  'agent-device replay ./session.ad',
  `agent-device wait absent 'label="Loading..."' 3000`,
  'agent-device test ./suite --platform android',
] as const;

const HELP_TOPICS = {
  commands: {
    summary: 'Full command catalog, global flags, configuration, and environment',
    body: 'agent-device help commands',
  },
  ...manualQaHelpTopics,
  maestro: {
    summary: getReplayPluginInstallation('maestro').summary,
    body: (coreVersion: string) =>
      getReplayBackendDeclaration(
        getReplayPluginInstallation('maestro'),
        getReplayPluginInstallation('ad'),
        (installation) => pluginInstallCommand(installation, coreVersion),
      ).help.body,
  },
  workflow: {
    summary: 'Normal agent-device bootstrap, exploration, and validation loop',
    body: `agent-device help workflow

Command shapes, refs, selectors, waits, recovery for the open -> snapshot -i -> settle -> verify -> close loop.

Command shape:
  Command lines only -- no prose, numbering, fences, pipes, or grep/head/tail/jq; raw output carries refs/hints. Order: subcommand, positionals, flags: agent-device open com.example.app --session checkout --platform android --relaunch
  Chain confident consecutive steps with &&: press 'label="Search"' --settle && fill 'label="Search"' "query" --settle. Fall back to one command at a time when a step is uncertain (ambiguous match, network result, unseen screen).
  Refs look like @e12; use the exact ref from the latest snapshot -i, never a placeholder (@ref, @eN, @Label_Name). Pin with -s<n> (press @e12-s4); every platform rejects a stale pinned ref -- refresh with snapshot -i or use a selector.
  close = agent-device close. App back is back; system back is back --system. Single taps are press/click; gesture tap touches 2 to 5 points at once. type never takes --settle: run type, then diff snapshot to verify. Known flow: batch --steps-file ./steps.json (help batch).
  Gestures: scroll/swipe for lists/flicks; gesture pan|fling|pinch|rotate|transform|tap|drag|path. Shapes and platform quirks: help gestures.

Bootstrap:
  open <app|url> returns the snapshot; --no-snapshot skips it. Selection: explicit --device/--udid/--serial, then session, booted/bootable local, or provider; --platform/--target only filter. Ambiguous/empty fails with bounded retry selectors; no provider fallback. An absent optional platform returns details.reason plugin-not-installed with its install command.
  Install arguments are app/package id then artifact path: agent-device install com.example.app ./dist/app.apk --platform android, then open <id> --relaunch. Use reinstall only when explicitly requested.
  Unknown app id: devices, then apps, then open <discovered-app-id>. Never open artifact paths or invent package ids; ask if lookup misses the target.
  Apple CI: prepare ios-runner after boot/install, before replay/test (help prepare). Remote/cloud: connect -> open -> commands -> close -> disconnect (help remote). Reusable scripts, secret-safe fills, replay repair: help scripting.

Snapshots and refs:
  snapshot reads visible state; snapshot -i gets current interactive refs only -- fast path before interaction. Default text is token-efficient; --raw/--json for full provider tree.
  Legend: @e12 [button] label="Add to cart" enabled hittable -> press @e12. [off-screen below] -> scroll down --until (a hint, not a ref).
  Refs stay valid until you press/click/fill/type/scroll/back/wait-for-async-UI, change app state, or find/diff print refs; open/--relaunch clears the stored snapshot outright.
  Prefer --settle and its diff when it shows the next target; refresh with snapshot -i only when you did not settle, it reported not settled, or output lacks what you need. A known selector/label after a mutation is often enough, since interaction commands refresh state internally.
  Truncated preview: snapshot -s @e12 (the current concrete ref), not get text. Missing target: scroll <dir> --until <selector>. TV/D-pad focus: help tv.

Selectors:
  id="field-email", label="Allow", role=button label="Search" -- not bare role keys (button="Search"); no CSS selectors/--selector/--text/raw x-y when refs/selectors exist. Full syntax: help selectors.
  Mutating selector ambiguity: press/click/fill/longpress collapse an ancestor chain only when it resolves to one actionable node. A non-hittable iOS app root yields to its matched control. Distinct subtrees fail with AMBIGUOUS_MATCH; geometry never chooses a winner. Retry a printed ref (pinned to refsGeneration) or narrow by role/id/text. Unique-match reads (is except exists/absent/text, get attrs, find get attrs) also refuse ambiguity; text reads accept matches that all show one text.
  hittable: false on a resolved element does not block dispatch (iOS AX flags are unreliable on deep RN trees); press/fill/click and find click/fill/focus/type return targetHittable: false plus a hint -- verify or re-target, not a failure.

Text entry:
  fill replaces; type appends to an already-focused field: fill 'id="field-email"' "qa@example.com"; type "Handle with care" --delay-ms 80
  fill <target> "" clears the field (replace with nothing); the empty argument must be present -- fill <target> alone is a missing argument.
  For dropped iOS text, retry with --delay-ms before clipboard paste (also Limrun iOS).
  Keyboard blocks the target (tap_keyboard_occludes_target, including iOS Maestro tapOn): use a visible dismissal control or gesture pan if supported. Android: keyboard dismiss. keyboard enter sends Return.
  iOS paste-prompt limits and Android IME/handwriting capture quirks: help debugging.

Session ordering:
  Stateful commands (open/press/fill/type/scroll/back/alert/replay/batch/close) run serially within one session. Parallelize only read-only commands, or separate sessions/devices.

Read-only and waits:
${WAIT_FAILURE_CONTRACT}
  snapshot/get/is answer read-only questions; snapshot -i is for refs. --settle confirms local UI quieted; delayed results use wait text "Expected result" or wait <selector> instead of polling; strict disappearance uses wait absent <selector>.
  wait stable [quietMs] [timeoutMs] (defaults 500/10000) is the fallback for open/relaunch/navigation, or an intentionally-unsettled mutation -- not after a --settle whose diff already shows the change. Ambiguous find: add --first or --last.

Navigation:
  Pick a coordinate gesture point near the target's center, away from edges/tab bars/nav bars/the home indicator (system navigation); macOS context menus are secondary clicks (help macos). Action sheets/menus/camera screens are normal UI: snapshot -i, press by label/ref, handle permission sheets via UI/alert. For a photo or video, run media add <path> before opening the picker. Ambiguous back: use a nav/back ref, tab-bar ref, or deep link.

Validation and evidence:
  Nearby mutation diff: diff snapshot -i; with no prior snapshot it initializes the baseline (zero changes) instead of failing.
  Named expectations need the exact text/selector via wait/is/get -- a bare screenshot/snapshot is not verification. Before declaring a task done, confirm the requested end state is actually visible on the current screen, scrolling it into view if needed; get text alone, or stopping one screen early, is not enough.
  When an action only reveals or reaches a target, verify the exact target, not just the action. Prefer testIDs/ids/selectors over visible text. Icon/tappable proof: screenshot --overlay-refs; if snapshot is sparse/AX-unavailable, use plain screenshot and coordinates, then retry snapshot -i on another screen.
  iOS merged: child ref => press it; else press parent @ref --settle. Names are not selectors.
  Perf/memory/log/network/trace/crash: help debugging. Recording, save-script, batch, replay repair: help scripting.

React Native: help react-native for Metro/Re.Pack reload, DevTools, RN overlays. JS-only change: metro reload, wait text "Home"; open --relaunch for native reset.

Lifecycle facts (trust these instead of probing): open without --relaunch is idempotent-foreground (native macOS: background); --relaunch restarts it. Plain close can stop its device; rules: help close. iOS can retain warm runners; runners/daemons self-idle after 5 minutes; stale leases self-reclaim. open reclaims other worktrees' warm runners; "already owned by another agent-device daemon" = outside arbitration. Env vars: help physical-device.

Escalate:
  help manual-qa scripted manual QA
  help dogfood exploratory QA report
  help validate engineering self-validation
  help debugging logs, network, alerts, traces, text-entry
  help scripting recording, save-script, batch, replay repair
  help gestures multi-touch gesture shapes/quirks
  help selectors syntax and matching
  help tv Android TV, tvOS, Vega VVD remote
  help react-devtools RN components, props/state/hooks, profiling
  help react-native RN hazards, Metro/Re.Pack, routing
  help remote remote/cloud config, lease, tunnels
  help macos desktop, frontmost-app, menu bar
  help web minimal browser loop
  help ios-system-ui SpringBoard, widget, system-UI`,
  },
  scripting: {
    summary: 'Reusable scripts, secret-safe fills, batch JSON, and replay repair',
    body: `agent-device help scripting

Use this for reusable .ad script authoring (save-script), scripted destination guards, secret-safe fills, batch multi-step JSON, replay divergence/repair, and evidence recording.

Script paths are the caller's:
  replay <path> and test <path-or-glob> resolve and read on the machine running the command, then send the script content (Maestro runFlow includes too) with the request. The same flows therefore run against a local daemon and against a remote one (AGENT_DEVICE_DAEMON_BASE_URL) with no copy step, and a missing script fails immediately, naming the path you typed. Against a remote daemon, outside a macOS app lease, open --save-script=<path> names a caller file: after each recorded action the client refreshes it with the recording so far, and close writes the final script there, as a local close does. While the client holds the recording's active record, a version it already saved, or an older one, is not written again: the result names the stored destination, and the file is not checked. If that file is missing while the session is still recording, the next recorded action writes it again; after close, reuse your original open command with --save-script=<path> --force to record again to the original destination. An existing file is refused unless you pass --force. A session closed by a process that does not share this client's state directory keeps the version from the last recorded action. Remote session save-script, replay/close --save-script, and --save-script in batch steps are refused. A daemon without the script-artifacts capability is refused before the open.
  test --json marks a failed test with infrastructure: true only when the owning runtime classified a device, runner, boot, or transport failure. It remains a failed test; consumers may use the tag to distinguish "the oracle did not run" from a behavioral replay divergence without weakening either gate.

Script line grammar:
  A .ad line is <command> [positional...] [flag...]. Whitespace splits tokens; a token quoted with " or ' is one argument, and single quotes keep a double quote literal, exactly as at the shell (press 'id="far"' is one selector). Values in double quotes are JSON strings (escape \\\\, \\", \\t, \\n). Values in single quotes are literal, as at the shell: a backslash keeps its own character and the only escape is \\' for an apostrophe. A script carries only the flags declared for that command and marked recorded, so the script form of a step matches the CLI form: scroll down --until 'id="x"', scroll down --pixels 316, wait 'label="Sign in"' --raw. CLI-only spellings and per-request options are not part of a step: --settle, --verify, scroll --duration-ms, and the device-selection flags (--platform, --serial, --device) are the common ones a script does not carry.
  For a snapshot step, use --depth 2, --depth=2 or -d 2. The depth must be a finite, non-negative number. Fractions round down.
  Use snapshot --actions to request custom accessibility action names on supported devices. Saved snapshot steps keep --actions.
  Reaching an off-screen target is viewport-independent in a script the same way it is at the CLI: write scroll down --until <selector>, not a fixed scroll amount that passes on one screen size and fails on another.
  A recorded element step writes its target as a selector. An id unique on the recorded screen is written alone (press 'id="submit"'); otherwise it writes alternatives such as role+label and label, joined with || (press 'role="button" label="Submit" || label="Submit"').
  press/click/longpress resolve their target once. Before interacting with a loading screen, add an explicit landmark wait: wait 'label="Continue"' 5000, then press 'label="Continue"'.

Reusable open-to-destination scripts:
  Arm recording on the first open, perform the full journey, verify the destination with a selector-targeted wait, then publish without closing:
    agent-device open com.example.app --relaunch --save-script=screen-x.ad
    agent-device press 'id="continue"' --settle
    agent-device wait 'role="heading" label="Screen X"'
    agent-device session save-script
  session save-script [path] [--force] publishes the sole recorded open through the destination guard, omits close, and leaves the session active. The guard is a selector wait on a labeled/id-bearing landmark: its identity is captured while armed and re-verified after the wait resolves at replay time, so a reshuffled screen with the same label elsewhere fails closed instead of false-passing. A duration wait, wait stable, wait absent, wait @ref, or a selector wait on an unlabeled element is not a destination guard. A second successful open aborts publication; start a fresh session to author again.
  Unparameterized fill/type inputs are literal .ad script content. For a sensitive fill, arm recording first, keep the live value in an env var, and name its replay placeholder explicitly:
    export AD_VAR_PASSWORD='<secret>'
    agent-device fill 'id="password"' "$AD_VAR_PASSWORD" --record-as PASSWORD
  The live app receives the value; recording state and the published script contain only \${PASSWORD}. Reuse the same name for repeated values; --record-as is fill-only, requires an armed recording, and is mutually exclusive with --no-record. Replay with AD_VAR_PASSWORD still set, or pass --env PASSWORD=<value>. Do not record passwords/tokens without --record-as; their literal text is written to the .ad target.
  To keep the value out of the CLI's argv as well, pipe it in with --text-stdin instead of a text argument:
    printf %s "$AD_VAR_PASSWORD" | agent-device fill 'id="password"' --text-stdin --record-as PASSWORD
  --text-stdin reads at most 64 KiB, removes exactly one trailing newline, and refuses a terminal, empty input, invalid UTF-8, or an extra text argument. While recording is armed, --record-as publishes \${VAR} and --no-record leaves the step out; passing neither is an error. Output shows the value as \${VAR} with --record-as and as [REDACTED] otherwise, including in error messages and in the requested, before and after read-back of an unconfirmed fill, which can hold a reformatted form of the value. With --settle, the diff line text, tail labels, and changingNodes labels are replaced whole; refs and counts stay. Without an armed recording the step is not recorded. It is not available inside batch steps.
  The privacy controls for typed input (--text-stdin and --record-as) keep the literal out of agent-device's own responses, diagnostics, and recorded scripts. They do not rewrite what the platform records: on iOS, XCTest writes its own diagnostic logs and its .xcresult bundle, and typed text can appear in both, on a simulator or a physical device. Treat those as sensitive, and use test-only credentials when they may be kept or shared.

Test attempts:
  Commands inherit the parent deadline even when the attempt has no timeout of its own. If the attempt has a timeout, its commands share the remaining time, capped by any earlier parent deadline.

Replay divergence and repair:
  With a selector, get and is keep --raw, --depth and --scope (get text id="total" --scope Cart). An is absent check requires a full-depth, unscoped capture. In find, wait, get, is, type, fill, press, click, swipe, gesture, keyboard and fold, quote literal flag names and leave options unquoted. For example, type "--delay-ms" 50 --delay-ms 5 types "--delay-ms 50" with a 5 ms delay between characters.
  In .ad scripts, keep each target annotation on the line immediately before its action. Replay preserves Unicode line and paragraph separators in target IDs.
  A failing replay/test step returns REPLAY_DIVERGENCE with a bounded report (screen digest, ranked selector suggestions, resume). Fix app state, then resume with replay --from <n> --plan-digest <sha256> (both from the report's resume field) to continue without re-running earlier steps; resume never re-executes skipped steps, so app state there is the caller's responsibility. --from is replay-only; test rejects it. The digest binds the script, includes, effective --platform/--target, and per-action runtime/identity; native .ad interpolation is late-bound so changing only its values keeps the digest, while Maestro environment substitution can change it.
  A resource step that cannot run in bounded batch/replay returns details.reason bounded_composite_resource_unsupported, details.shape, and dispatched: no for that step. Affected commands include perf, audio, record, trace, some logs operations, close when it would dispose an owned capture or release a provider lease, and acquisition that would recover another session's durable resources. Existing-session open preserves its owned resource handles. An Android test IME alone is restored by ordinary close, including a bounded step; restoration may settle after the remaining composite time. If restore fails, close retires the session but retains its device claim: inspect the device and claim before recovery, rather than retrying close on the retired session. details.standaloneCommandName names the public command when known; it is not a complete command. Run the original refused step separately with its original arguments and options, the same --session value, and the same private CLI context. For replay, inspect the failed source line. After completing the step directly, use resume.alternateFrom with planDigest if offered and steps remain; resume.from retries the same bounded step and refuses it again. An authored .ad command without a resource classification fails closed with shape <command>:unclassified. Inspect completed steps before retrying the composite; earlier steps may have changed the app. A nested test with an attempt timeout or --record-video is refused before its first attempt; direct test keeps its own timeout behavior.
  Native .ad session takeover: replay <file>.ad --keep-session suppresses exactly an authored terminal close and returns the surviving session for continued commands. --update/-u is a no-op (ADR 0012); every divergence already carries the same ranked suggestions.
  Agent-supervised repair: arm replay <file>.ad --save-script[=<out>] before step 1 (armed once; --from continuations do not need it again). Every divergence carries a repairHint: record-and-heal means press the correct control via a blessed @ref from the divergence's screen.refs, recorded, then replay --from <n+1> --plan-digest <sha256>; state-repair means the script is correct but app state is not -- fix state with --no-record actions, then replay --from <n> to re-run the unchanged step; caution means a blind re-press may repeat the mistake; manual means no safe automated repair could be proven. Read-only inspection you run to locate the repair target (snapshot -i, get attrs, find ... list, is) is excluded from the healed script by default; pass --record on a read step you want kept. End the repair with close --save-script[=<out>] (default <stem>.healed.ad); review its diff before promoting it over the original. Running close --save-script before a required resume aborts the repair with no script written.

Batch:
  agent-device batch --steps '[{"command":"open","input":{"app":"settings"}},{"command":"wait","input":{"kind":"duration","durationMs":100}}]'
  agent-device batch --steps-file ./steps.json --json
  Step keys are command, input, and optional runtime -- that is the whole accepted shape. input holds the command's structured fields, not its terminal spelling: a CLI positional becomes a named field (target, text, direction) and a flag becomes a camelCase key (--settle -> "settle":true). Accepted commands, that mapping, and runnable press/fill/snapshot steps: help batch.
  Maestro full-suite validation on connected devices uses one test command with a comma-separated --device list and --shard-all (--shard-split only to split suite entries across devices):
    agent-device test ./e2e/maestro --maestro --device udid1,emulator-5554 --shard-all 2

Recording:
  record start/stop. Default scope is app (needs an active open session); use --scope device/system for whole-screen capture spanning multiple apps/home/settings. --quality medium|high on Android and Apple targets. stop burns touch overlays into the video by default; --hide-touches skips that for the fastest raw recording, and is recommended for gesture-heavy iOS simulator proof videos since overlay timing depends on a stable runner session. record stop --hide-touches skips the overlay for that recording only, so a runner that learns at stop whether it keeps the video draws the overlay only into the ones it keeps. Android adb screenrecord has a 180s limit, so long Android recordings return as multiple MP4 chunks while the daemon stays alive; after a daemon restart, record stop recovers only manifest-owned chunks. record stop is safe to repeat: if its request window ended while the daemon was still exporting, running it again in that session returns the completed recording instead of starting a second one. If a leased remote session ends while a recording runs (lease expiry, release, or close), the daemon finishes it and keeps the video and telemetry downloadable for 15 minutes by a request that sends the ended lease id (x-agent-device-lease-id); GET /artifacts lists them with the sessionName.
  With a remote daemon, record stop ./out/demo.mp4 saves the video there and any gesture telemetry at ./out/demo.gesture-telemetry.json. Without a path on stop, the client saves the files in the working directory and warns.
  record contact-sheet <video.mp4> [--out <sheet.png>] reads an exported MP4 back and writes one PNG holding the frames where the screen visibly changed, each labeled with its elapsed time. It is how you read a recording you cannot play, and it needs no session or device; the frames come out of that file, so the sheet cannot describe a screen the video does not contain. The sample grid is bounded and spread over the whole clip, so it reports coverage, not a review: a flash that opens and closes between two sample times is not in it. Needs a macOS host and an MP4 (a WebM recording is refused).
  Tracing: trace start ./trace.log, trace stop ./trace.log (path is positional, not --path).`,
  },
  gestures: gestureHelpTopic,
  selectors: selectorsHelpTopic,
  tv: {
    summary:
      'Android TV (incl. Fire TV on Fire OS), tvOS, and Vega OS focus-first remote navigation',
    body: (coreVersion: string) => `agent-device help tv

Use this when the target is Android TV (including Fire TV devices on Fire OS over ADB), Apple TV/tvOS, or an Amazon Vega OS TV app running in the Vega Virtual Device (VVD) or on Vega OS TV hardware in developer mode. TV surfaces are focus-first: move focus with remote/D-pad buttons, then activate the focused control.

Core loop:
  agent-device open Settings --platform android --target tv --session tv
  agent-device snapshot -i --platform android --target tv --session tv
  agent-device tv-remote press down --platform android --target tv --session tv
  agent-device is focused 'label="Profiles"' --platform android --target tv --session tv
  agent-device tv-remote press select --platform android --target tv --session tv
  agent-device screenshot ./tv-focus.png --overlay-refs --platform android --target tv --session tv

Vega OS:
  Vega OS is driven through the SDK-matched Vega CLI and VDA, not ADB.
  The VVD and Vega OS TV hardware in developer mode (for example a Fire TV running Vega OS) are both supported.
  Use --platform vega --target tv. Hardware lists by its <ip>:<port> serial; connect it with vda connect <ip>:5555.
  ${pluginInstallCommand(getOptionalPlatformPluginDeclaration('vega')!, coreVersion)}
  vega virtual-device start
  agent-device devices --platform vega --target tv
  agent-device open <component-id> --platform vega --target tv --session vega-tv
  agent-device tv-remote press down --platform vega --target tv --session vega-tv
  agent-device tv-remote press select --platform vega --target tv --session vega-tv
  agent-device close <component-id> --session vega-tv
  vega virtual-device stop
  Use a component ID from the app package or Vega SDK tooling (no app inventory yet), and --serial VirtualDevice or --serial <ip>:<port> to pick a device.
  On hardware, the Automation Toolkit starts only once /tmp/automation-toolkit.enable exists: vda -s <serial> shell touch /tmp/automation-toolkit.enable, again after a reboot.
  Input commands run in one persistent vda shell per device, and Automation Toolkit calls go over a vda forward port, so vda must be found (vega which vda) and list the device; otherwise they are refused with the reason, except open, close and remote keys, which then run through the Vega CLI. If the app opens no keyboard, fill sends delete presses and text directly to the focused field. KEY_DELETE does not fire onChangeText, so a controlled field cleared by fill "" can show its old value again on the next render.
  The VVD is never booted implicitly; start it with vega virtual-device start.
  snapshot reads the UI tree from the on-device Automation Toolkit. tap and fill act on the element at the point through the toolkit, because TV hardware has no touch screen. type works, and keyboard dismiss presses Back only while the system keyboard dialog is open.
  Screenshot, swipe/scroll, touch long press, focus-by-point, install, logs, and performance commands remain unsupported.

Buttons:
  Examples: tv-remote longpress select; tv-remote press select --duration-ms 500. Syntax: tv-remote [press|longpress] <button> [--duration-ms <ms>]
  Android TV, tvOS, and Vega OS: up, down, left, right, select, menu, home, back. Vega OS also accepts channel-up and channel-down.
  Android TV also accepts volume-up, volume-down, mute, power, sleep, wake, media-play-pause, media-play, media-pause, media-stop, media-next, media-previous, media-rewind, media-fast-forward, channel-up, channel-down, last-channel, guide, info, captions, tv-input, color-red, color-green, color-yellow, and color-blue.
  android-keycode:<n> sends a raw Android TV keycode from 1 to 2147483647. tvOS refuses every additional button. Vega OS refuses the additional buttons except channel-up and channel-down. Phones and WebDriver sessions refuse tv-remote. Power and sleep can turn the screen off; success confirms dispatch without waiting for an app or screen change.
  The LG webOS and Samsung Tizen plugins accept up, down, left, right, select, back, media-play, media-pause, media-stop, media-rewind, and media-fast-forward; Tizen also accepts media-play-pause, media-next, and media-previous. They refuse every other button.
  ok, center, and enter are input aliases for select; command output still reports button: "select".
  longpress is CLI sugar for --duration-ms 500. --duration-ms overrides that preset.
  --duration-ms holds a tvOS or Vega OS remote button for that exact duration. On Android TV, any positive duration maps to the ADB longpress form because Android input keyevent has no exact hold duration.
  Vega OS uses the exact hold duration through inputd-cli in the VVD.

Android TV:
  Android TV uses ADB keyevents behind agent-device tv-remote. Keep command plans on agent-device; do not switch to raw adb keyevent.
  Use --target tv when a host has both phone/tablet and TV emulators/devices.
  Fire TV devices and emulators running Fire OS (Android-based) connect as Android TV devices over ADB: enable ADB debugging, run adb connect <ip>:5555, and use --platform android --target tv. Discovery reads the amazon.hardware.fire_tv system feature, so a Fire TV that declares no leanback feature is still a tv target.

tvOS:
  tvOS is driven by the Siri Remote focus engine, not coordinate taps.
  back maps to the Menu remote button; home maps to the Home remote button.
  Use --platform ios --target tv for Apple TV simulators and devices.

Focus and visual truth:
  On Android TV and tvOS, if snapshot -i exposes a focused node, verify it with is focused <selector>.
  On tvOS, snapshot -i can report focus on the outer tile when duplicate accessibility wrappers collapse.
  Use wait focused=true only when repeated snapshots preserve focus metadata for the app.
  If the app exposes only a surface view, or focus metadata is transient, use screenshot --overlay-refs, screenshot, or diff snapshot as visual truth and keep moving focus with tv-remote. On Vega OS, use snapshot as the structural view and the device display as visual truth, because screenshot is unsupported.
  Do not assume press/click @ref works on Android TV, tvOS, or Vega OS until the desired element is focused.`,
  },
  ...debuggingHelpTopics,
  'react-devtools': {
    summary: 'React Native components, props/state/hooks, and render profiling',
    body: `agent-device help react-devtools

Use this for React Native internals the accessibility tree cannot show: the component tree, a component's props and state (including the value a screen received, such as a parsed API response), hooks, and owners, errors and warnings components logged while rendering, and render performance (slow renders, rerenders and their causes, commits over a 16 ms frame).

Components:
  agent-device react-devtools tree [@ref|Name] [--depth 8] [--limit 60]
  agent-device react-devtools find <Name> [--exact]
  agent-device react-devtools inspect <@ref|Name>
  agent-device react-devtools errors

Render profiling:
  agent-device react-devtools profile start
  agent-device react-devtools profile stop
  agent-device react-devtools profile report [Component]
  agent-device react-devtools profile commit [N]

Connection:
  Every command except profile report and profile commit, which read the saved profile, attaches to the app's JavaScript runtime through its Metro dev server: a development build on React Native 0.74 or newer, with no app, Metro, or Babel changes and no start or connect step. It is verified on Android emulators and iOS simulators, through agent-device proxy, and on remote bridge sessions, where it uses the Metro server next to the agent: the session's binding from metro prepare, or --metro-host/--metro-port. A device-facing Metro URL, such as the bridge's, refuses the debugger connection.
  Add --app <bundle-id> when several apps share the dev server, --metro-device <name> when one app runs on several devices connected to it, and --metro-port/--metro-host (or --bundle-url) when the dev server is none of: the one the session is bound to, the one the session's app reports (an iOS simulator app opened with plain open on a local device), or localhost:8081.

Component inspection:
  Start with find <part of a name> or tree; both print @c refs. Wrapper chains such as providers collapse onto one line, and three or more consecutive siblings with identical subtrees, such as list rows, collapse into one line with a count; run tree @ref to open a branch.
  inspect takes an @c ref, or a name only one mounted component has. It prints the owners that rendered it, its props, state, hooks (custom hooks list the hooks they call), and what it logged while rendering. It fetches up to 8 nested objects or arrays one level deeper, so a nested value such as a parsed API response prints its fields; deeper values print as short previews.
  When a screen shows a wrong value, inspect the screen component: the state or props it rendered from show the value it received.
  errors lists the mounted components that logged console errors or warnings while rendering, with the messages. When the app's React DevTools backend does not attribute every log to a component, as on React Native 0.74 and 0.76, errors says its list can be incomplete; check logs as well.
  Refs are DevTools element ids: they change when a component remounts or the app reloads, so find again after either.
  With a React DevTools window connected to the app, tree, find, errors, and inspect by name fail with tree-unavailable; close it and reload the app.

Profiling loop:
  1. Run profile start immediately before the interaction; keep the window narrow.
  2. Drive the interaction with normal agent-device commands. When correlating with logs, run logs clear --restart before the first logs mark.
  3. Run profile stop. It saves the recording, then prints the commit count, render time, commits over the 16 ms frame budget, and ranked findings, each naming a component, its evidence, and a fix. If changed-prop inspection is interrupted after collection, profile report and profile commit can still read the saved recording.
  4. Drill into one finding with profile report <Component> or profile commit <N>. Without an argument, report lists components by self time with why they rendered, and commit lists commits in order (the slowest when capped).
  5. After a fix, repeat the same start, interaction, and stop, and compare the findings.

Findings:
  slow-render: the component's own render is expensive. memo-defeated: a memoized component often re-renders because props change identity. parent-cascade: the component often re-renders with unchanged props, state, and context when its owner renders. context-cascade: most of the component's renders come from context changes. effect-chain: the component triggers a follow-up commit right after rendering, likely state set in an effect. render-storm: one component commits many times per second. eager-mount: hundreds of instances mount in one commit. slow-commit: a commit of three frames or more that other findings leave mostly unexplained.
  Commit workMs sums fiber self times and determines render time and slow commits. durationMs is the largest updated subtree.
  Timings come from development builds and run slower than release builds; compare runs instead of reading absolute numbers.

Rules:
  Every command is an agent-device subcommand: agent-device react-devtools ...
  Do not repeatedly raise table limits such as --limit 50 or --limit 200; drill into one component with profile report instead.
  For network evidence, use agent-device network dump --include headers; headers is not a positional argument.

Example:
  agent-device logs clear --restart
  agent-device logs mark "before catalog search"
  agent-device react-devtools profile start
  agent-device fill 'id="catalog-search"' "tart" --delay-ms 80
  agent-device logs mark "after catalog search"
  agent-device react-devtools profile stop
  agent-device react-devtools profile report CatalogScreen
  agent-device network dump --include headers

Use snapshot, screenshot, logs, network, perf frames, and perf memory for device/app runtime evidence. Use react-devtools when component internals or React rendering performance matter.`,
  },
  cdp: {
    summary: 'React Native CDP targets, JS heap snapshots, and leak triage',
    body: `agent-device help cdp

Use this when a React Native or Expo app exposes a CDP target through Metro and
the task needs JavaScript heap growth checks, heap snapshot diffs, allocation
hotspots, retained-object leak evidence, or a small runtime eval to confirm JS
state. Do not use this as the default React Native profiler.

Setup:
  Start Metro and open the app first. For Android devices/emulators, make sure Metro is reachable from the app, typically with adb reverse tcp:8081 tcp:8081. The open --metro-port 8081 option sets this up for you.
  When an iOS simulator app opened with plain open on a local device reports its dev server, target list without --url looks there instead of scanning the default ports.
  In remote bridge sessions, omit --url for target list/select after connect; agent-device derives the Metro CDP URL from the prepared remote runtime.
  agent-device cdp target list --url http://127.0.0.1:8081
  agent-device cdp target select <target-id>

Quick JS heap signal:
  agent-device cdp memory usage sample --label baseline --gc
  # perform the suspected leaking action with agent-device commands
  agent-device cdp memory usage sample --label after-action --gc
  agent-device cdp memory usage diff --base jm_1 --compare jm_2
  agent-device cdp memory usage leak-signal --since jm_1

Retained-object proof:
  agent-device cdp memory snapshot capture --name baseline --gc
  # perform the suspected leaking action
  agent-device cdp memory snapshot capture --name after-action --gc
  # perform cleanup/navigation that should release the objects
  agent-device cdp memory snapshot capture --name cleanup --gc
  agent-device cdp memory snapshot diff --base ms_1 --compare ms_2 --limit 10
  agent-device cdp memory snapshot leak-triplet --baseline ms_1 --action ms_2 --cleanup ms_3 --limit 10
  agent-device cdp memory snapshot retainers --snapshot ms_3 --id <node-id> --depth 8 --limit 10

Allocation pressure:
  Use allocation sampling to find where allocations were created, not to prove a leak:
    agent-device cdp memory allocation start --name suspected-flow --interval 32768 --stack-depth 32
    # perform the flow once
    agent-device cdp memory allocation stop
    agent-device cdp memory allocation hotspots --limit 10
    agent-device cdp memory allocation source-maps

Recommended subset:
  cdp dynamically runs a pinned CDP helper through npm; the first run may download the pinned package, and later runs can reuse the npm cache.
  Every argument after cdp is passed to the CDP helper. Put agent-device global flags before cdp when you need the outer CLI to consume them.
  Use cdp memory usage, memory snapshot, memory allocation, and targeted runtime eval.
  Avoid cdp profile cpu, trace, network, and console by default because agent-device already has perf cpu, trace, network, logs, and react-devtools guidance for those areas.

Runtime eval:
  After cdp target select, read a JS value: agent-device cdp runtime eval --expr '<expression>' --await
  --expr reaches only globals the app exposes. Module imports, such as AsyncStorage, are not globals. If it cannot reach the value, report that. Do not guess.

Output contract:
  Until cdp has a compact leak report command, synthesize one from memory usage diff, snapshot diff, leak-triplet, and retainers. Report heap deltas, top retained classes/shapes, leak-triplet rows that stayed high after cleanup, and the shortest useful retaining paths. Do not paste raw heap snapshots or large allocation profiles into the response; use exported artifacts only when the user asks for raw data.

Target caveats:
  React Native/Hermes implements a subset of browser CDP. If a command reports an unsupported method, keep the target selected and switch to heap usage samples plus heap snapshots. Prefer react-devtools profile for render causes; prefer perf memory sample or perf memory snapshot for native/process memory.`,
  },
  'react-native': reactNativeHelpTopic,
  'physical-device': {
    summary: 'Connected phone/tablet setup and iOS signing prerequisites',
    body: `agent-device help physical-device

Use this when the target is connected hardware instead of a simulator/emulator.
For simulator/emulator flows, use help manual-qa for routine QA or help workflow for the full reference.

Discovery:
  agent-device devices --platform ios
  agent-device devices --platform android
  With multiple devices present, select one: --device <name>, or --udid <udid> (iOS) / --serial <serial> (Android) when names collide.

iOS physical-device prerequisites:
  Xcode, xcrun xcdevice, and xcrun xctrace must be available from the selected Xcode.
  The device must be paired/trusted, connected, unlocked when needed, and have Developer Mode enabled. A paired device that CoreDevice cannot reach (devicectl tunnelState unavailable: unplugged or off the network) is listed with booted: false, and commands refuse it with details.kind not_ready and details.tunnelState unavailable.
  Modern devices visible to devicectl use CoreDevice. Older devices that devicectl does not return use the XCTest backend automatically. The devices command can leave out one that macOS usbmuxd does not list, because agent-device cannot control it.
  XCTest-backed devices must already have the target app installed and should be opened by bundle ID; app inventory, install/reinstall, logs, performance sampling, recording, deep links, and launch arguments require CoreDevice.
  XCTest-backed runner commands travel through macOS usbmuxd; keep the trusted device connected by cable.
  The AgentDeviceRunner XCTest host must be signed before commands can run on a physical device.
  Start with Automatic Signing and only these env vars:
    AGENT_DEVICE_IOS_TEAM_ID=ABCDE12345
    AGENT_DEVICE_IOS_BUNDLE_ID=com.yourname.agentdevice.runner
  Find team ids and Apple Development signing certificates with:
    security find-identity -v -p codesigning
  If Xcode cannot choose a profile, set AGENT_DEVICE_IOS_PROVISIONING_PROFILE to the profile name/specifier, not a file path.
  AGENT_DEVICE_IOS_SIGNING_IDENTITY is optional; omit it unless xcodebuild asks for a specific identity.
  The profile/team must allow AGENT_DEVICE_IOS_BUNDLE_ID and <id>.uitests.
  A runner startup failure names its class in error details.reason rather than only in prose: signing_no_development_team, signing_provisioning_profile_missing, signing_auth_key_incomplete, signing_auth_key_invalid_path, bundle_identifier_already_registered, signing_unspecified, devtools_security_developer_mode_disabled (the Mac's DevToolsSecurity setting, which says nothing about the device's Developer Mode toggle), simulator_service_hub_unavailable (an Xcode too old for the host macOS: macOS refuses to load its DTServiceHub, so every runner launch fails; the command stops as soon as the refusal reaches runner.log, and selecting an Xcode that supports this macOS on the daemon host is the fix), simulator_set_destination_not_found (a --ios-simulator-device-set simulator the selected Xcode cannot resolve; names the set), device_developer_mode_disabled (read from an iPhone's own report before the runner builds, and the only device state that stops a run up front), device_developer_disk_image_unavailable (also read from the device, and published on a startup failure that named no cause of its own, since iOS 17+ mounts the developer disk image on demand during build and launch rather than gating the build), runner_listener_port_in_use (the runner listener failed with EADDRINUSE binding its assigned port), runner_automation_mode_stalled (a physical iPhone or iPad timed out enabling UI Automation or testmanagerd did not reply to control-session initiation before the connect deadline), or build_failed_unclassified when nothing proved a cause. The two device reasons are never inferred from tool output or from each other. Branch on details.reason and follow hint; the message is for humans.
  First-run XCTest setup/build can take longer than normal commands; keep the device connected and use --debug to inspect signing/build diagnostics if setup times out.

Android physical-device prerequisites:
  Enable USB debugging and confirm the device appears in agent-device devices --platform android.
  Android does not need the iOS runner signing setup. For React Native/Expo Metro reachability, read help react-native.

iOS runner transport:
  CoreDevice-backed devices use USB (usbmux) when connected by cable and the CoreDevice tunnel over Wi-Fi. agent-device selects the tunnel even when Finder's "Show this iPhone when on Wi-Fi" is enabled.

iOS physical-device recording:
  A CoreDevice iPhone or iPad on a USB cable of this Mac records its USB screen-capture source (the source QuickTime Player records) at native resolution near 60 fps, video only, when the recording transports are this host's own. Otherwise it records runner screenshots at a low frame rate. record start and record stop --json name the recorder in recordingBackend.
  A capture source carries the device name, not its UDID. A device that has no learned source matches its source by name, among the capture sources not learned for another device. When every other Apple device in the daemon's inventory with that name has a learned source, the match is exact: the recording learns the uniqueID of the source and records it in ~/.agent-device/ios-usb-capture-sources. The record is a hint: when that directory cannot be written, nothing is learned and later recordings match by name again. Later recordings of a learned device open its source by uniqueID while that source has the device name, whatever other devices are named, and do not read the device inventory. When the learned source does not appear or has another name, the recording matches by name instead, and only a newer exact match replaces the record. So devices that share a name all keep USB capture when you connect and record them one at a time. Two devices that share a name and have no learned source cannot be told apart: give one of them a unique name for one recording.
  When USB capture cannot record, the runner records instead, and recorderFallbackReason names why: ios_usb_capture_camera_access_not_authorized, ios_usb_capture_device_name_shared (no capture source is learned for the device, and another Apple device in the daemon's inventory, cabled or wireless, that has no learned source, or another USB capture source on this Mac that is not learned for another device, has the name, so give the device a unique name in Settings > General > About > Name for one recording; or the daemon could not read its device inventory, so check agent-device devices and retry), ios_usb_capture_source_of_another_device (no capture source is learned for the device, and another device learned the capture source that matched its name while it started; retry record start), ios_usb_capture_device_not_found (when a source is learned for the device, neither it nor another source with the device name appeared, and the record is kept for the next start), ios_usb_capture_no_frames (screen asleep or locked), or ios_usb_capture_start_busy. This happens only before the first frame. After it the recorder never changes.
  agent-device never asks for camera access. Allow it for the app that runs agent-device in System Settings > Privacy & Security > Camera, then restart the daemon. The first frame can take several seconds, and up to about 10 s after the previous USB capture recording of the device stopped.
  USB capture recordings start one at a time on this Mac, for every daemon and every user, through the start lock /private/tmp/agent-device-ios-usb-capture-start.lock. Another user's recording holds it until its first frame. A lock file that another account owns and does not let this user read fails with ios_usb_capture_start_lock_unusable; ask that account or an administrator to remove the file.

App Store Connect API key for headless hosts (iOS):
  On a host with no Xcode sign-in (a CI or headless Mac), give the build an App Store Connect API key so automatic provisioning resolves without a GUI session:
    AGENT_DEVICE_IOS_AUTH_KEY_PATH=<absolute path to the .p8 key file>
    AGENT_DEVICE_IOS_AUTH_KEY_ID=<key id from App Store Connect>
    AGENT_DEVICE_IOS_AUTH_KEY_ISSUER_ID=<issuer id from App Store Connect>
  Set all three or none. A partial set fails the build before it starts with details.reason signing_auth_key_incomplete. The key path must name a readable regular file; otherwise the build fails before it starts with details.reason signing_auth_key_invalid_path, naming the variable instead of the path.

Runner and daemon lifecycle (applies to simulators too):
  open without --relaunch is idempotent-foreground for an already-running app, except native macOS app opens keep it in the background (help macos); neither restarts the process. open --relaunch restarts the app; on iOS simulators this collapses to one simctl launch --terminate-running-process call instead of a separate terminate-then-launch.
  If a relaunch leaves an existing session's device effects unconfirmed, close can release its claim; idle shutdown retries cleanup and leaves an unconfirmed claim stale, while embedded runtimes and AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS=0 require close because they do not shut down for idleness.
  No runner read launches a session app that is not running: snapshot, wait, is, get, a reading find, and an interaction's leading reads (a gesture's viewport read, the capture that resolves a selector click/fill) answer the retriable APP_NOT_RUNNING instead of bare-launching over a launch SpringBoard still holds behind its deep-link confirmation. Only open, activate, and a command that mutates without a leading read bring a stopped app up.
  On Apple silicon with Xcode 26.2 or later, or 27.x, stable releases can download a matching iOS Simulator runner on the first launch without a local runner cache. The CLI builds locally when the download is unavailable or the exact Xcode and SDK builds differ.

  close keeps a healthy iOS simulator XCTest runner warm by default so the next open on that simulator (same udid in the same simulator set) skips the runner build, unless the close stopped the device (this session's open booted it, or --shutdown), the session was recording, or its device lease ends on close. A lease allocated with retainOnClose can keep the runner between sessions; releasing or expiring that lease stops its runner unless a session outside the lease has taken over the device. A retained runner auto-stops after an idle window (default 5 minutes); set AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS to override, or 0 to disable idle stopping. close keeps the runner of a CoreDevice iPhone or iPad in the same way, except one started with --ios-xctestrun-file. That runner also ends itself soon after the same idle window when its daemon is gone or the device is unplugged, unless idle stopping is disabled. A new daemon stops a runner that an earlier daemon kept on the device and starts a fresh one. Lease release, expiry, and graceful daemon shutdown still clean up runners they own. Only a ready runner is retained, and on a simulator only with an observed listener; close retires unfinished prewarm recovery. Losing the retained simulator listener stops that generation, and graceful daemon shutdown stops idle retained runners rather than handing them off without supervision.
  A local Apple XCTest runner has a 24-hour maximum lifetime from startup by default. Set AGENT_DEVICE_RUNNER_MAX_LIFETIME_SECONDS on the daemon to a nonnegative whole number of seconds up to 4294967295. Set 0 to disable the limit (UInt32.max seconds). Invalid values use the default and warn with --debug. A running runner keeps its lifetime when adopted by a new daemon. This does not change idle expiry. Each AGENT_DEVICE_STATE_DIR runs its own daemon. It self-exits after an idle window (default 5 minutes, matching the runner idle-stop default) once it has no open sessions, no in-flight requests, and no active recording; set AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS to override, or 0 to disable idle reap.
  A client starting a local daemon waits while the daemon process stays alive and keeps publishing startup progress, so an overloaded host makes startup slower, not failed. It stops at a ceiling (default 120 s; set AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS to a positive integer number of milliseconds to override) and names the outcome in error details.reason: startup-listen-denied (the host refused the daemon's loopback listen, as a sandbox does; rerun agent-device with host access), startup-exited (the process ended before registering for another cause), startup-stalled (alive, no startup progress for a fixed 60 s window the ceiling variable does not change), or startup-ceiling (a startup was still live when the ceiling passed — this client's daemon or another client's; the client stops its own launch and never signals another client's live daemon. Only a progressing own launch outlasts the 60 s stall window, so a ceiling set below 60 s also ends a silent own launch this way). When macOS refuses to start /bin/ps, as a sandbox does, agent-device reads process identities through /usr/bin/perl; if the sandbox refuses both, a daemon start, stop or replacement fails at once with details.reason process-table-refused. details.phases carries the startup phase timings it observed and details.startupTimeoutMs the effective ceiling. Branch on details.reason, never on the message. The variable is read only when a client must start a daemon: a value that is not a positive integer fails with INVALID_ARGS before the daemon spawns, and a client that only attaches to or reuses a running daemon never reads it. A sandbox around the client can also refuse the client's own connect to a daemon that runs outside it, with EPERM or EACCES; that is not a startup outcome and needs no daemon launch. The command then fails with details.reason daemon-connect-denied, naming that errno, the transport, port and daemon it could not reach. A connect refused with another errno is ordinary unreachability and is reported as such. That daemon keeps running: the client replaced, retired and signaled nothing. Rerun agent-device with host access.
  On iOS simulators, open prepares app accessibility and marks the keyboard's first-use sheets (the swipe-typing introduction and the multilingual keyboard tip) as shown before launching an app or URL, so they do not cover the keyboard on the first text entry. If a running app has an empty accessibility tree after an earlier XCTest session, use open <app> --relaunch, then snapshot -i. A preparation failure is logged and does not block launch.
  A command that needs the shared local daemon starts it for its state dir when none runs (device status and device release --stale never contact one). When the running daemon comes from another version or build, the command replaces it only if the daemon reports no work: no in-flight request, session, repair session, or live lease (a streaming resumable upload and a host human-control hold that names no lease are not counted); otherwise it fails with details.reason daemon-busy and leaves the daemon alone. A daemon that agreed to leave is waited for up to 60 s and never signaled while it drains; one still running then fails with details.reason daemon-drain-timeout unless it answers nothing and is provably a daemon process, which is force-retired. A daemon from a release that predates this check is never replaced and fails with daemon-incompatible. End a busy or older daemon deliberately with agent-device daemon stop --state-dir <path>. Node clients always attach: they never start, replace or retire a daemon, and fail with daemon-not-running or daemon-incompatible. Use ensureDaemon() to start or replace a detached daemon explicitly. ensureDaemon({ host }) launches the daemon with that environment and working directory, and fails with details.reason daemon-launch-host-unapplied instead of reusing a daemon it did not start.
  daemon stop --state-dir <path> stops a detached daemon with process signals after verifying its identity. On non-Windows hosts it waits up to 75 s for the daemon to finish its own teardown before it forces the exit. On Windows the stop signal force-terminates the daemon (mode forced, cleanupConfidence unknown). For a live embedded runtime, stop refuses with details.reason daemon-owner-embedded and a hint naming the host PID. Only internal hosts can create an embedded runtime. The CLI cannot stop it while its host is live. Stop refuses live unrecognized ownership with daemon-owner-unrecognized and sends no request or signal. Stop retires an embedded or unrecognized registration when its recorded host lifetime has provably exited. Without --clean, an unreadable daemon.json fails with daemon-record-unreadable. daemon status shows host-owned or owner-not-recognized. Clients attach to a matching embedded runtime. Explicit ensuring refuses to replace a live embedded or unrecognized owner; a provably exited owner can be retired so the state directory stays usable. Detached stop and cleanup use the lifetime and ownership from one registration read. --clean requires proven detached ownership; embedded, unrecognized and unreadable records fail with daemon-clean-not-detached because that cleanup walks the owner's whole process tree. The SDK stopDaemon(connection) runs this same stop for a detached daemon ensureDaemon() returned, and leaves a successor on the state dir alone; an embedded daemon is closed through its owning host.
  A macOS or BSD daemon registered before this release stores a raw lstart rendering, which cannot be compared against this build's start-time token: stop then refuses with details.terminationReason identity-unverified and sends no signal, keeping daemon.json and the lock. Older registrations that store a Linux /proc or Windows start-time token still stop normally; a Linux registration read through the ps fallback (for example with an unreadable boot_id) has the macOS and BSD limits. Stop such a daemon with the same (older) agent-device build that started it, or end it as its owner (SIGTERM to the recorded PID) before running this build against that state dir; deleting the state dir also works once the owner is known dead. On macOS or BSD, do not run an older and a newer build on one host: runner leases and device claims are host-global, so the older build can read a newer start-time token as a reused process, and records that an older build wrote stay unverified until their owner stops the process. That covers the daemon registration, the companion tunnel, runner leases, and other records that store a process start time.
  On a machine shared by several agents, set AGENT_DEVICE_SESSION_IDLE_TIMEOUT_MS to also expire an individual session that has taken a host-global device claim and then received no commands for that long; the claim is released and the next command on that session answers SESSION_NOT_FOUND with details.reason SESSION_IDLE_EXPIRED naming the window and the device. Off by default, because on a shared host "idle" and "thinking" are indistinguishable: only set it where an abandoned claim blocking every other agent is the worse failure. Sessions holding a remote lease or any active capture (recording, logs, audio, performance, or trace) are never expired this way.
  A stale iOS runner lease — its owner process dead, or its AGENT_DEVICE_STATE_DIR deleted — is reclaimed automatically instead of failing with "is already owned by another agent-device daemon". A live owner's runner is also reclaimed when the requesting daemon holds the host-global device claim for that device: claims are exclusive, so holding one proves the runner's owner released the device and merely kept the runner warm. The error remains only for owners outside claim arbitration (a pre-claims build, or daemons pointed at different claim stores).

Device busy and ownership:
  DEVICE_IN_USE has two flavors. "already in use by session X" is this daemon's session table: reuse it with --session X, or run close --session X first. "owned by session X in workspace Y" is the host-global device claim another session — from this daemon or another worktree's daemon — or an in-flight command holds; there may be no session to close, and it is never retriable, so run the error's exact recovery command instead of retrying.
  On a shared proxy, session list, doctor, wait progress, and busy errors use the same rule. Without tenant isolation, only leased sessions in your scope appear. Send the holder's lease ID to see its name.
  Inspect ownership without any daemon: agent-device device status (add --stale to list the claims it hides: dead, PID-reused, missing-state-directory, and daemon-replaced owners, some of which may still run; agent-device device release --stale settles and releases only owners proven unable to release). Its devices list inspects whether a new session can take each claimed device: acquirable true means no claim blocks it, false names the reason in blockedBy (live-owner, owner-pid-reused, owner-process-still-running, owner-liveness-unknown, claim-record-inconsistent, or a resource such as screen-recording-cleanup-pending that still waits for disposal). owner names the claim's owner when its record decodes: the holder that blocks the device, or, when acquirable, the reclaimable owner open would settle (one whose process exited, or one a newer daemon replaced, which may still be running). It is an inspection, not a promise: status cannot see a reboot and runs no recovery, so open may decide differently, and a daemon's own abandoned claim, which status reports as blocked by that live owner, open through that same daemon may still take. A dead or replaced owner that retains nothing does not block by itself. hiddenStaleClaims counts the claim records this view hides and is not an availability signal, so read acquirable: a hidden owner whose PID was reused or whose state directory is gone, and pending resource cleanup, each still block the device. devices marks rows that are claimed, so pick an unclaimed device instead of contending.
  A live foreign owner is released by closing its session from its own workspace or stopping its daemon: agent-device daemon stop --state-dir <owner state dir> (the error names the state dir). The device itself can settle a claim: when it rebooted after that claim was taken, its app, runner, and accessibility session were destroyed, so open reconciles the owner's resources, takes the claim, and reports the release in warnings. Never recover by hunting PIDs with ps/kill. boot/install/shutdown take the same claims as open and refuse foreign-claimed devices identically; they do not ask the device about its boot.

For iOS SpringBoard, widget, or other system-UI surfaces, read agent-device help ios-system-ui.`,
  },
  'ios-system-ui': iosSystemUiHelpTopic,
  foldable: foldableHelpTopic,
  remote: {
    summary: 'Direct proxy, hosted sessions, and remote config',
    body: (coreVersion: string) => `agent-device help remote

Remote connection providers use the same lifecycle:
  connect -> install/open -> commands -> close -> disconnect

Providers:
  DeviceRouter (paid hosted devices): Prefer local or already connected devices. Ask the user before signing in. With a CLI login or AGENT_DEVICE_CLOUD_API_KEY, compare devices, capabilities and prices across providers with agent-device connect cloud list --json. Get user approval for time and cost before booking.
  Booking: agent-device connect cloud --platform ios|android|harmonyos starts a hosted session. Use --needs to require capabilities, --vendor to select a vendor (without --platform, the platform comes from the catalog when the vendor offers exactly one of ios and android, or only harmonyos), --device and --os to select a configuration, and --max-minutes to request a duration of at least 5 minutes; the cloud service refuses a shorter one, and when it names maxMinutes the CLI reports INVALID_ARGS with details.reason invalid_request and details.field maxMinutes. Use --max-usd <decimal> to cap the session charge. Use --app-url <url> to preload an app from an HTTPS archive on a supported offering. Filter offers with --platform, --form, --device, --os and --vendor. Config file keys platform and device set filter defaults. The osVersion key works only in a user config file or in a config file selected with --config; a project agent-device.json rejects it. Skip offers without a book hint. Pass the flags from the book column to connect cloud --session <name>. Add the offer’s --platform if missing. If book omits --os, use a configuration without an osVersion default. Never infer --os from a displayed version. Fixed images and pools can show versions you cannot select. For a build, require --needs app-install. connect cloud succeeds only when the assigned device answers a fresh read of its text size setting (settings text-size, no value), or an unrecorded snapshot when its provider has no text-size read. It takes the lease of a proxy front first and never launches an app, changes a setting, or installs a runner. The next command uses that device and lease without another wait. A harmonyos booking first installs the HarmonyOS plugin when it is missing, then checks hdc and that the provider plugin can attach the phone; a failed check books nothing and ends no session. After sign-in, a new booking first checks that the account can start a session, with the platform and the transports it offers to create. When setup, the balance, a temporary account limit (account_throttled), or a full set of sessions (concurrency_limit) blocks it, a terminal lists every blocker with its link, offers to open the links, and checks again every 5 s, or after the delay an account limit names, for up to 30 min until the cloud answers ready; Ctrl-C ends with connect_cancelled (stage readiness, exit 130) and books nothing. With --json, piped output, or CI, connect fails once with ACCOUNT_ACTION_REQUIRED, details.blockers, and the links. A spending cap or budget (account_cap_exceeded, key_budget_exceeded, sponsored_budget_exceeded) fails at once with every blocker, because waiting does not lift it. A sponsored budget resets monthly and only support can raise it: the step asks the team owner to contact support and names the reset date (details.resetsAt) when the cloud sends one, or, without one and with budget left, offers a shorter session. When no vendor matches and no account blocker is reported, connect leaves the refusal to create (no_vendor_matches). A forced replacement ignores concurrency_limit, because the check counts the session it replaces; create decides after the old session is released. A forced replacement checks before it ends the old connection. A cloud without the check books as before. One budget of 300 s starts after sign-in and covers the vendor's platform lookup, lock, allocation, lease, device readiness check, and publication for every vendor. A new booking pauses it for the account readiness check and any wait for the account, then resumes with the time that is left. Progress goes to stderr; --json prints one result with ready: true, readyElapsedMs, timings: [{stage, ms}] for the client stages it ran (auth, lock, cleanup, plugins, create, renewal, attach, lease, probe, commit) in the order each first ran, with a repeated stage added to its first entry, and grantedDevice (model, osVersion) when the granted device is known; --verbose prints the timings too, and the readiness receipt sent to the cloud session API carries the same timings, except that commit is counted only up to the moment the receipt is built; the human output prints the granted device on a Device: line. Set AGENT_DEVICE_NO_CLOUD_RECEIPTS=1 to disable readiness and build receipts. A failure tries to end the lease and hosted session, reports details.cleanup (run disconnect when it is unconfirmed), and names details.reason and details.stage: connect_timeout, connect_cancelled (exit 130 after Ctrl-C), target_mismatch, probe_unsupported, or probe_invalid_reply. Save the first --json result for optional cheaperOffers and metro.mechanism. A retry on a ready session omits both. Run the same connect again to retry; on a ready session it checks the same device again and reports the same session. Switching a session name between a direct and a hosted connection needs disconnect first (connection_kind_conflict); --force replaces a hosted connection and ends its old allocation first.
  Remote config: agent-device connect --remote-config ./remote-config.json uses a local profile.
  Direct proxy: agent-device connect proxy --daemon-base-url <proxy-agent-device-url> stores the shared proxy profile and client identity. Use https or a loopback http URL such as an ssh -L forward. Other plain http URLs fail with insecure_credential_transport unless AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT=1 is set in the client environment.
  BrowserStack (plugin, install separately): agent-device connect browserstack verifies credentials, the exact device, and a bs:// app reference, then stores a local provider profile. It does not create an App Automate session.
  AWS Device Farm (plugin, install separately): install the @agent-device/aws-device-farm plugin, then agent-device connect aws-device-farm verifies credentials and the exact project, device, and optional app upload, then stores a local provider profile. It does not create a remote access session.
  TestMu AI (plugin, install separately): agent-device connect testmu verifies credentials and the exact virtual device (emulator or simulator) or, with --provider-device-type real, real device and OS version, then stores a local provider profile. --provider-app takes an lt:// app reference, an https URL, or a local path: connect looks an lt:// id up among your uploads for that device pool, while URL and local sources are uploaded and validated when open creates the session. It does not create a hub session.
  Limrun (plugin, install separately): agent-device connect limrun verifies access to the selected iOS or Android instance service, then stores a local provider profile. It does not create an instance.
  Revyl (plugin, install separately): agent-device connect revyl verifies credentials against the Revyl backend, then stores a local provider profile with the platform, optional --device model and --provider-os-version, and a required --provider-app https URL: Revyl downloads and installs that build when it starts the device. It does not rent a device. Revyl refuses open --launch-args before it stops or launches an app. Use open <url> without launch arguments for a deep link.

After direct-provider connect:
  Read the printed Device, App, Next, and workflow-note lines. They are also available as verification/device/app/liveSession/nextSteps/notes in --json output.
  BrowserStack, AWS Device Farm, and TestMu AI create the hosted session on open. open needs the installed package or bundle identifier, not the app artifact name, ARN, or lt:// id.
  Before provider allocation, apps lists compatible uploaded app assets without creating an instance when the selected provider exposes a catalog. open <exact-asset-name> creates the instance with that asset, resolves its installed app id, and launches it. install remains available when the app comes from a fresh local path or URL.
  AWS Device Farm cannot install after allocation. If local verification reports no attached app, run the printed reconnect command with --session <name> --force before open.
  With an AWS Device Farm profile that uses a remote daemon, set awsAppArn in the profile and repeat your original connect invocation with --force before open.
  Do not run devices as a pre-open catalog probe for direct providers; it can allocate the deferred provider session. Limrun is the exception for apps: before allocation it lists uploaded assets for the selected platform.

Device cloud interfaces:
  CLI is the canonical bootstrap path: connect limrun/browserstack/aws-device-farm/testmu/revyl, then use normal open/snapshot/click/close/disconnect commands; artifacts are provider-dependent.
  JavaScript can skip persisted connect state by passing leaseProvider plus provider fields to createAgentDeviceClient or per-command options.
  MCP exposes operational tools such as open, snapshot, click, close, and artifacts. It does not expose connect/disconnect. For direct-provider sessions, run CLI connect first in the same state dir. Use the CLI for sessions started by connect cloud.

Plugin installation: the lines below name the plugin each provider needs, and plugin help is available before installation. plugins list --json reports your installed plugins. A missing catalog plugin returns plugin-not-installed with its installation command. A selected plugin that cannot supply the provider returns plugin-unavailable unless build identifies a load failure. In that case, build reports build_plugin_load_failed with the load error and available repair steps. A loaded plugin without build support returns build_provider_unavailable. A plugin is needed where the device is driven: a command that dispatches to a configured remote daemon is answered by that daemon's own plugins. After changing plugins, close sessions and stop an existing local daemon with the same --state-dir before the next device command.
${providerPluginHelp(coreVersion)}

Plugin-driven cloud sessions: connect cloud offers the cloud API every installed plugin package that supports hosted attachments. A session that needs a missing, inactive, or incompatible package fails with cloud_plugin_required and names the package; install or update it and retry. Each plugin's docs list its host prerequisites, such as Android SDK Platform-Tools for ADB-based devices. The CLI stores only the scoped session credential, in private session files, and never prints it or the viewer link; --show-viewer opens the link. When that credential expires or is rejected (cloud_attachment_token_rejected), run the same connect again: it renews the credential for the same device. connect also renews a credential that ends within 5 minutes, before the session deadline. An idle session ends after five minutes without commands, which stops port forwarding and log capture; run open <app> --metro-port <port>, then logs start, to restore them. If the provider plugin declares keepsIdleDevice, the session stays open until its credential ends, at the latest at the booking deadline. vendor_unavailable can mean a busy device or a provider outage. After a refused booking, run connect again or choose another --vendor. If renewal of an established session returns vendor_unavailable, the session keeps running. Run connect again later or disconnect. If renewal fails during the first connection check, connect rolls back the new session. For app_preload_failed, check that --app-url serves the app archive and run connect again. Both booking refusals start no session. The CLI shows short plain messages and Retry-After delays of up to 86400 whole seconds. With --json, check error.message, error.details.reason and error.details.retryAfterSeconds when present. client_upgrade_required means the cloud service needs a newer agent-device for the request; the hint shows the server's explanation, or a generic one, and the upgrade command, npm install -g agent-device@latest. cloud_session_ended means the cloud session ended; run disconnect --session <name>, then connect to book a new one. Name default when you connected without --session.

Cloud session security and recovery:
  Cloud API URLs require HTTPS or loopback HTTP by default. Set AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT=1 in the CLI environment to allow a plain HTTP cloud API URL on a protected route.
  Device endpoints require TLS or loopback for local testing.
  Authenticate to the hosted API with agent-device auth login or AGENT_DEVICE_CLOUD_API_KEY.
  To cancel a new pending booking during allocation or the first device check, run disconnect --session <name> with the same state directory, cloud API origin and original API key or CLI login account. A bare disconnect cancels a pending default booking. Connect exits 130 with connect_cancelled. Check the disconnect result and retry disconnect if it cannot confirm release. During sign-in or the account readiness check, Ctrl-C books nothing. Disconnect does not interrupt a repeated connect that checks an existing booking.
  After a connect timeout, use the original hosted account or API key. Retry with the same session and allocation options, or run disconnect --session <name> to check and end the pending session. Name default when you connected without --session, because a plain disconnect can target another connection.
  If the connection record is malformed, unreadable, or unsafe, check the original account with the hosted broker and end any active session before repairing local state.
  In CI, give each job its own AGENT_DEVICE_STATE_DIR and end it with disconnect --all. It releases every connection in that directory, also a booking that a stopped connect left, and exits 1 if a release failed or is still pending. Run it again to retry what is left.
  Hosted disconnect reports the cost when available. Use connection cost <cloud-session-id> after finalBy to check a provisional amount.
  If the hosted broker cannot confirm that disconnect ended the session, the CLI keeps an active connection available. Retry disconnect --session <name> under the owning account, naming default when you connected without --session.
  A hosted session serves only the identity that booked it: the same cloud API origin, and the same API key or the same CLI login account (a stored login counts even when expired). An API key and a CLI login are different identities, even for one account. Device commands, connection status, disconnect and disconnect --forget refuse a credential of another identity with cloud_connection_credential_mismatch. To clear only a local hosted connection, run disconnect --forget --session <name>; it needs no credential, but another identity can block it. Unset AGENT_DEVICE_CLOUD_API_KEY and retry disconnect --forget. If a stored login still blocks it, revoking that login ends devices booked with it. Run agent-device auth logout with the same --state-dir, then run disconnect --forget again. Plain disconnect needs the owning credential. The rental may continue until its deadline.
  A hosted session behind a proxy front leases its device like connect proxy. connect takes that lease before its readiness check, and later commands use it. disconnect attempts to release the lease after the hosted broker confirms the session ended. If the front is unreachable, the lease ends when its heartbeats stop. After the session deadline, the next session command or disconnect removes the expired session.

Direct proxy flow for a remote Mac/simulator:
  On the Mac with simulator/device access:
    cloudflared tunnel --url http://127.0.0.1:4310
    # In a second terminal, after the tunnel reports its public name:
    agent-device proxy --port 4310 --public-origin https://example.trycloudflare.com
  If the local daemon exits after an idle period, the proxy starts a replacement before forwarding the next authenticated request. An authenticated health check can start the replacement. An anonymous health check cannot.
  Forwarding headers do not set upload ticket origins. For an ephemeral tunnel, obtain its public name, then configure and restart the proxy.
  On the remote client:
    export AGENT_DEVICE_SESSION=checkout-agent
    agent-device connect proxy --daemon-base-url https://example.trycloudflare.com/agent-device --daemon-auth-token <token>
    agent-device devices --platform ios
    agent-device open Maps --platform ios --device "iPhone 17 Pro"
    agent-device snapshot -i --platform ios --device "iPhone 17 Pro"
    agent-device artifacts --json
    agent-device close
    agent-device disconnect

Leased sessions: a connection from connect proxy, connect (cloud), another connect provider, or a remote config that sets leaseProvider leases its device for one agent. Every command on it that takes a session, from connect to disconnect, names its session with --session <name>, AGENT_DEVICE_SESSION, or a config session. A command that takes no session, such as auth, daemon, device, plugins, proxy, or web, runs on no connection. It never reads the active connection or leases a device through a remote config. Without a session, a command that takes one fails with INVALID_ARGS, reason REMOTE_SESSION_REQUIRED, before anything is leased, and never falls back to the connection another agent on the machine saved last. The exception is the hosted cloud session named default: connect cloud without a session books it, and a command without a session then uses it as --session default would. Set AGENT_DEVICE_SESSION once per agent or CI job before connect. Close a live session before you reopen it under a different lease.

Proxy lease by device spec:
  Without --udid or --serial, open, install, reinstall, uninstall, and install-from-source through connect proxy send --platform, --target, and --device on the lease allocate, and the backend in front of the daemon picks the device. On open, install, reinstall, and uninstall, --os <version|range>, --image-tag <tag>, --device-mode <slim|full>, --device-baseline <name>, --device-needs <feature,...>, and --physical add a device spec to that request. install-from-source takes no spec flags. A non-blank osVersion, imageTag, deviceMode or deviceBaseline, a non-empty deviceNeeds list, and physical: true name a spec key, sent as given; the backend validates its value (for example, Android --os is an API level, --device-mode full asks for an unslimmed iOS simulator, and --device-baseline names a saved device state the backend restores; it is unrelated to diff screenshot --baseline <path>). A blank string, an empty deviceNeeds list, and physical: false name nothing, from the CLI, the SDK, or MCP. A value of another type fails with INVALID_ARGS, reason device-spec-invalid. connect proxy stores the spec keys it names as defaults like --platform and --device.
    agent-device open MyApp --platform ios --device "iPhone 17 Pro" --os ">=26"
    agent-device open MyApp --platform android --os 34 --image-tag google_apis_playstore
    agent-device open MyApp --platform ios --device-needs push,contacts
  The CLI sends deviceNeeds as an array of slim simulator features to keep running. The backend validates the names. An empty list requests no features. The order of feature names does not affect lease reuse.
  A backend that honours the spec returns the granted device as lease.device (model, osVersion, imageTag, physical, deviceMode when it reports one, baseline {name, version} when one was restored, and needs when it confirms which simulator features it kept running); open --json prints it. A non-empty deviceNeeds request is refused without a matching feature acknowledgment. A lease that reports no deviceMode is accepted without confirming the mode. A daemon, local or behind agent-device proxy, refuses a request that names a spec key with UNSUPPORTED_OPERATION, reason device-spec-unsupported, and details.keys, and records no lease. When the backend returns a lease without lease.device, with deviceMode slim for a full request, or without baseline.name equal to the requested --device-baseline, the CLI releases that lease, unless the allocation explicitly reports reuse (created: false). The command then fails with UNSUPPORTED_OPERATION, reason device-spec-unsupported, and details.released reports whether a release it attempted succeeded. A live lease serves a later command only when every spec key the command names equals the one the lease was allocated by; otherwise the command fails with reason CONNECTION_DEVICE_CONFLICT. Run connect --force to lease by another spec.

Human takeover of a leased remote device:
  Run agent-device takeover using the active remote connection and session. It pauses state-changing agent commands until Ctrl+C while snapshots and other read-only diagnostics remain available. Tenant requests can control only their admitted lease device. Local takeover without a remote device lease is not supported.
    agent-device takeover --session remote-session
    agent-device takeover status
    agent-device takeover release <hold-id>
  A script holds the device of its admitted lease with takeover hold. The hold pauses device mutations served by that lease until the TTL passes or release removes it; reads and heartbeats keep working. The hold takes backend, provider and device identity only from the admitted lease. While it is active, device mutations and allocation from any device-scoped lease this daemon serves for that device refuse with DEVICE_IN_USE (human_control_active), and reads keep working.
    agent-device takeover hold --session remote-session --reason "handing to QA" --ttl-ms 60000
    agent-device takeover release <hold-id>
  An HTTP-mode daemon also accepts authenticated GET/PUT/DELETE requests at /admin/human-control/holds on its loopback listener. Host administrators supply the exact lease backend/provider/device key and use the local daemon token, not a tenant credential. This host-admin route is intentionally not forwarded by agent-device proxy. Holds do not survive daemon restart; re-establish them after reconnecting. The same listener and token serve GET/PUT/DELETE /admin/leases, where a host allocates a macos-app lease confining a client to one app (<bundleId> or <bundleId>@<pid>); tenants cannot allocate one.

Cloud profile flow:
  export AGENT_DEVICE_SESSION=checkout-ios
  agent-device connect cloud --platform ios
  agent-device open com.example.app
  agent-device snapshot
  agent-device disconnect

TestMu AI virtual-device flow (emulators and simulators):
  ${pluginInstallCommand(getProviderPluginDeclaration('testmu')!, coreVersion)}
  export LT_USERNAME=... LT_ACCESS_KEY=... AGENT_DEVICE_SESSION=checkout-ios
  agent-device connect testmu --platform ios --device "iPhone 16" --provider-os-version 18.0 --provider-app lt://APP-id
  agent-device open com.example.app
  agent-device snapshot -i
  agent-device close
  agent-device artifacts --json
  agent-device disconnect

TestMu AI real-device flow:
  agent-device connect testmu --provider-device-type real --platform ios --device "iPhone 16" --provider-os-version 18 --provider-app ./MyApp.ipa --session checkout-real
  Real iOS devices are listed by major OS version (18, not 18.0) and install a signed .ipa. Real and virtual devices have separate upload APIs, so pass an lt:// id uploaded for the pool you connect to.

${renderTvPluginFlows(
  pluginInstallCommand(getProviderPluginDeclaration('webos')!, coreVersion),
  pluginInstallCommand(getProviderPluginDeclaration('tizen')!, coreVersion),
)}
BrowserStack hosted-device flow:
  ${providerPluginInstallCommand(BROWSERSTACK, coreVersion)}
  export BROWSERSTACK_USERNAME=... BROWSERSTACK_ACCESS_KEY=... AGENT_DEVICE_SESSION=checkout-android
  agent-device connect browserstack --platform android --device "Google Pixel 8" --provider-os-version 14.0 --provider-app bs://app-id
  agent-device open com.example.app
  agent-device snapshot -i
  agent-device close
  agent-device artifacts --json
  agent-device disconnect

AWS Device Farm hosted-device flow:
  ${providerPluginInstallCommand(AWS_DEVICE_FARM, coreVersion)}
  export AWS_REGION=us-west-2 AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... AWS_SESSION_TOKEN=... AGENT_DEVICE_SESSION=checkout-android
  agent-device connect aws-device-farm --platform android --aws-project-arn <arn> --aws-device-arn <arn> --aws-app-arn <arn>
  agent-device open com.example.app
  agent-device snapshot -i
  agent-device close
  agent-device artifacts --json
  agent-device disconnect
  AWS Device Farm currently supports Android and iOS WebDriver sessions only; Vega OS and Vega Fire TV ARNs are not routed.

Limrun direct-device flow:
  ${providerPluginInstallCommand(LIMRUN, coreVersion)}
  export LIMRUN_API_KEY=... AGENT_DEVICE_SESSION=checkout-android
  agent-device connect limrun --platform android

  Limrun creates remote iOS simulators and Android emulators only. Do not pass local device selectors such as --udid, --serial, or --device.
  Set LIMRUN_IOS_MODEL=ipad or LIMRUN_IOS_MODEL=watch before connect limrun --platform ios to create an iPad or Apple Watch. Existing instances are detected automatically.
  To drive an existing instance without the API key, set LIM_IOS_INSTANCE_URL and LIM_IOS_INSTANCE_TOKEN, or LIM_ANDROID_INSTANCE_URL, LIM_ANDROID_INSTANCE_TOKEN, and LIM_ANDROID_INSTANCE_ADB_URL, from the instance status before connect. agent-device then never creates or deletes that instance; install and reinstall sync local app files without LIMRUN_API_KEY. Android still needs its ADB URL to connect. The apps command before the first open requires LIMRUN_API_KEY to list stored assets.
  Set LIMRUN_KEEP_ALIVE=1 to ping the instance every 30 seconds while a session is open, so an idle session does not hit the Limrun inactivity timeout. It is off by default.
  To capture network traffic, connect with --provider-network-logs --provider-network-hosts <app API hosts>. artifacts and close write the HAR and print its path and any capture failures; the HAR on the daemon host holds raw headers and bodies. After a remote or proxy close, they also print the id of a redacted download if one could be prepared. By default it is removed after the first complete download or after 15 minutes. Captured traffic exits through the daemon host.
  To send only some hosts out through the daemon host's network without capture, for example an allowlisted backend, connect with --provider-egress-hosts <hosts> instead (at most 64 domains). Traffic is not inspected and no HAR is written; DNS-over-HTTPS in the app bypasses the route.
  agent-device apps
  agent-device open Example.apk
  agent-device snapshot -i
  agent-device close
  agent-device disconnect

Revyl cloud-device flow (plugin, install separately):
  ${pluginInstallCommand(getProviderPluginDeclaration('revyl')!, coreVersion)}
  export REVYL_API_KEY=... AGENT_DEVICE_SESSION=checkout-ios
  agent-device connect revyl --platform ios --provider-app https://downloads.example.test/app.zip
  agent-device open com.example.app
  agent-device snapshot -i
  agent-device close
  agent-device disconnect
  Revyl starts a device from its own pool, so --device and --provider-os-version are preferences it picks from rather than a catalog lookup; leave them unset to get a simulator that is already warm. --provider-app must be an https URL it can download. connect verifies the key without renting a device; the device is rented on the first command that needs it and released on close or disconnect.
  A direct Revyl profile refuses open --launch-args, clipboard and iOS back before rental. Revyl snapshots omit appName and appBundleId because the foreground app is unknown. Even after open <app>, open <url> omits appBundleId in CLI results and appId in the Node client. On iOS, open <app> <url> and open <app> --launch-url <url> can restart a running app.

Local profile flow:
  agent-device connect --remote-config ./remote-config.json
  agent-device open com.example.app
  agent-device snapshot
  agent-device disconnect

Script flow, per-command config:
  agent-device open com.example.app --remote-config ./remote-config.json
  agent-device snapshot --remote-config ./remote-config.json
  agent-device disconnect --remote-config ./remote-config.json

Rules:
  connect and disconnect are top-level commands. Do not write agent-device remote connect or agent-device remote disconnect.
  Name your cloud session with --session or AGENT_DEVICE_SESSION on every command. Run disconnect to end it. Use the cloud API key from connect for disconnect as well.
  Disconnect checks for pending rentals without starting a new one. Disconnect can interrupt commands still running on that session.
  Set AGENT_DEVICE_CLOUD_BASE_URL to the cloud session API URL when using a custom endpoint.
  Prefer connect --remote-config over --daemon-base-url, --tenant, --run-id, and --lease-id when using a local profile.
  Use agent-device proxy for direct tunnel access to a Mac you control. Expose the proxy through cloudflared/ngrok, configure --public-origin with the public tunnel origin, then run agent-device connect proxy with the tunnel URL and printed token before normal commands.
  Use Limrun, BrowserStack, AWS Device Farm, TestMu AI, and Revyl through local provider profiles; they do not accept a remote agent-device daemon URL.
  Device cloud credentials must be available before the command starts. Limrun uses LIMRUN_API_KEY, or the LIM_*_INSTANCE_* variables for an existing instance. BrowserStack uses BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY. TestMu AI uses LT_USERNAME and LT_ACCESS_KEY. Revyl uses REVYL_API_KEY, with REVYL_API_URL to point at another Revyl backend. AWS Device Farm uses the AWS CLI credential chain, including CI-provided AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY/AWS_SESSION_TOKEN, AWS profiles, or web identity role variables.
  A local daemon keeps the Limrun, BrowserStack, TestMu AI, and Revyl credentials it started with. When the shell holds different ones, the first command that allocates a lease refuses with reason provider-credentials-changed; run agent-device daemon stop with the same --state-dir, then rerun the command. A shell that sets none of them uses the daemon's. A daemon with an HTTP auth hook serves remote callers and does not compare.
  A lease for a dormant provider returns the plugin's reason and credential hint. A lease for an absent provider or a provider that failed to register refuses with UNSUPPORTED_OPERATION, reason provider-not-registered, and lists the registered providers, plus the plugins that failed to register as failedPlugins; no lease is recorded. For an absent managed provider, the error includes its package and install command. Install the package on the daemon host and restart the daemon. Provider-less leases, proxy, and cloud need no provider runtime.
  Direct-provider connect performs read-only provider calls and saves active connection state only after verification succeeds. It never creates a device, instance, App Automate session, or AWS remote access session.
  Provider connect requires --session or AGENT_DEVICE_SESSION. Concurrent callers must name their own session on every command.
  To replace a hosted connection, pass --session <name> --force with the existing session name.
  Prefer short-lived AWS role credentials in CI. Generated connection profiles store app/device selectors and ARNs, not Limrun API keys or instance tokens, BrowserStack or TestMu AI access keys, or AWS credentials.
  For local Metro on Limrun Android or iOS, start Metro in this project, then run open <app> --metro-port 8085. Android uses ADB reverse. Limrun iOS forwards only localhost:8085 without inspection. Close or disconnect to remove the route.
  After closing a device cloud session, run agent-device artifacts --json to retrieve provider video/log/dashboard URLs when the provider has made them available.
  connect proxy stores the connection profile and client identity. Proxy device leases are acquired on open and expire after five minutes without commands; when a lease expires or is released, the daemon ends the session opened under it and frees its device; devices may inspect proxy inventory without allocating.
  Multiple agents can share one proxy when each uses connect proxy, open, commands, close, and disconnect.
  Use disconnect to end a hosted session. For direct proxy connections, close also releases the device lease.
  A busy direct-proxy device error means another agent owns the device until it closes or its inactivity lease expires.
  Keep the proxy token secret. Anyone with the token can control the proxied daemon.
  The token authenticates the host, not each client. A leased session accepts only requests that send its lease id, which open saves in the connect proxy connection; a raw --tenant/--session request fails with UNAUTHORIZED, reason LEASE_SESSION_MISMATCH.
  A daemon with AGENT_DEVICE_HTTP_AUTH_HOOK configured treats HTTP requests as remote: host-path install sources are rejected, as are install and reinstall binary paths, push payload files, and xctrace template files; uploaded artifacts remain supported, inline push JSON remains supported, and Maestro runScript, evalScript, and JavaScript conditions are rejected. No-hook local HTTP and socket flows retain their local behavior.
  A daemon started with AGENT_DEVICE_DAEMON_POLICY=<policy.json> enforces that policy for every request, including batch steps and replay actions: it can limit which devices are visible and bindable, allow or deny commands (Maestro flows reach the daemon as the runtime command), and deny device-shutdown. A denial is UNAUTHORIZED with details.reason DAEMON_POLICY_DENIED; do not retry it. Use an allowed command or device, or ask the daemon operator to change the policy; a denied capability such as device-shutdown has no allowed alternative. A plain close skips the denied implicit stop of a local simulator or emulator this session's open booted, succeeds, and reports the kept local device in warnings. Explicit close --shutdown fails with UNAUTHORIZED and details.reason DAEMON_POLICY_DENIED.
  If local/proxy iOS reports that the runner is already owned by another agent-device daemon after lease admission, retry after the owning session closes or after lease expiry. If the conflict repeats, clean stale daemon state on the machine with simulator access.
  Do not use --config as a remote profile flag. --config loads CLI defaults; --remote-config selects remote daemon/profile settings.
  For self-contained scripts, pass the same --remote-config to every operational command, including disconnect; a preceding connect is optional but not required.
  For remote artifact installs, use install-from-source <url>; do not download CI artifacts locally first. For a GitHub Actions artifact, pass its signed download URL: the Location header of GET https://api.github.com/repos/<owner>/<repo>/actions/artifacts/<id>/zip. The URL expires after about one minute.
  After connect, let the active remote connection supply runtime hints.
  For connected phone/tablet setup and iOS signing prerequisites, read agent-device help physical-device.
  Use --debug when remote connection or transport errors need diagnostic ids and remote log hints.`,
  },
  macos: {
    summary: 'macOS desktop, frontmost-app, and menu bar surfaces',
    body: (coreVersion: string) => `agent-device help macos

Use macOS only when the task targets desktop apps, desktop surfaces, or menu bar extras. Install the macOS plugin with ${pluginInstallCommand(MACOS_PLATFORM_PLUGIN_DECLARATION, coreVersion)}.

Open and inspect:
  agent-device open TextEdit --platform macos
  agent-device snapshot -i --platform macos

Surfaces:
  --surface is an open flag; the session keeps it, so later commands do not repeat it.
  --surface app            normal app session
  --surface frontmost-app  inspect whichever app is frontmost
  --surface desktop        desktop-wide surface
  --surface menubar        menu bar extras and menu bar-only apps

Menu bar app example:
  agent-device open "Agent Device Tester Menu" --platform macos --surface menubar
  agent-device snapshot -i --platform macos

Context menu example:
  agent-device click @e66 --button secondary --platform macos
  agent-device snapshot -i --platform macos

Rules:
  Use open and snapshot -i for menu bar inspection. Do not output inspect as a command.
  Context menus are not ambient UI: secondary-click a visible target, then re-snapshot and use the new menu-item refs.
  Do not let iOS simulator-set scoping hide macOS desktop targets.
  Prefer refs/selectors over raw coordinates.
  macOS snapshot rects are window-space; use current refs or overlay refs instead of guessing coordinates.
  On the default XCTest backend a read (snapshot, get, find) of a session app that sits behind other windows is answered from where it sits, without raising the app; interactions and a window-level screenshot of that app still bring it forward.
  With AGENT_DEVICE_MACOS_APP_BACKEND=native, each app opened on the app surface is its own device: sessions on different apps run in parallel; a same-app or whole-Mac (desktop, menubar, frontmost-app) session conflicts.
  The daemon reads AGENT_DEVICE_MACOS_APP_BACKEND when it starts; daemon status shows its backend. A command that reaches the Mac from a shell that sets another backend fails with reason macos-app-backend-mismatch before it acts; run agent-device daemon stop with the same --state-dir, then rerun. A shell that sets none uses the daemon's. A remote daemon does not compare.
  An app session opens its app in the background and opens or closes only that app (open <url> goes to it). It refuses clipboard, settings, and audio probe; use a --surface desktop session for those, or a new --session for another app.`,
  },
  web: {
    summary: 'Minimal browser workflow with the managed web backend',
    body: (coreVersion: string) => `agent-device help web

Use --platform web only for the minimal browser command loop exposed through agent-device.

Dependency:
  Browser mechanics come from a managed, pinned agent-browser backend. agent-device owns command/session/replay integration, selectors/refs at the command surface, and artifact routing; agent-browser owns browser launch, page control, screenshots, and browser-specific behavior.
  Use --platform web when a browser step belongs inside an agent-device session, replay, batch, MCP, or typed-client flow. Use agent-browser directly for standalone web automation.
  Before first use, set up and verify the managed backend:
    ${pluginInstallCommand(getOptionalPlatformPluginDeclaration('web')!, coreVersion)}
    agent-device web setup
    agent-device web doctor
  Web automation requires Node 24+.
  With AGENT_BROWSER_CDP set, web setup installs only the backend for a browser you already run. Supply the same port or WebSocket URL in the daemon environment. In this mode, web doctor checks the backend executable and that AGENT_BROWSER_CDP is set.

Planning rule:
  For web command plans, output only agent-device command lines. Do not add prose, numbering, Markdown fences, shell pipes, or agent-browser commands unless the task is explicitly standalone browser automation outside agent-device.

First-slice loop:
  Audio probe start uses duration seconds first, then bucket milliseconds.
  ${pluginInstallCommand(getOptionalPlatformPluginDeclaration('web')!, coreVersion)}
  agent-device web setup
  agent-device web doctor
  agent-device open https://example.com --platform web
  agent-device snapshot -i --platform web
  agent-device get text @e2 --platform web
  agent-device is visible 'label="Welcome"' --platform web
  agent-device find text "Welcome" exists --platform web
  agent-device find label "City" type "Paris" --platform web
  agent-device click @e12 --platform web
  agent-device hover @e14 --settle --platform web
  agent-device fill @e13 "qa@example.com" --platform web
  agent-device wait text "Welcome" 3000 --platform web
  agent-device record start ./artifacts/web-flow.webm --platform web
  agent-device network dump 25 --include headers --platform web
  agent-device audio probe start 10 1000 --platform web
  agent-device screenshot ./artifacts/web-home.png --platform web
  agent-device screenshot ./artifacts/web-full.png --platform web --fullscreen
  agent-device viewport 1280 900 --platform web
  agent-device record stop --platform web
  agent-device close --platform web

If the backend requires confirmation, close reports a cleanup failure and the browser stays open. Leave the browser session idle so the managed backend can close it after its idle timeout (5 minutes by default).

Supported in agent-device web sessions:
  open <url>, snapshot -i, get text/attrs, is visible/hidden/exists/absent/focused/text, find text/selector, click/press @ref or selector, hover @ref or selector, fill/type @ref or selector, wait text/selector/absent, network dump, audio probe, screenshot, record start/stop with WebM output, close, and replay scripts made from those commands.
  hover moves the pointer without pressing so hover-gated UI (row toolbars, menus) appears; use --settle to read what it revealed, then act on the fresh refs. hover @ref hovers the browser element handle directly; pair --settle with a selector or coordinates (web refs carry no geometry, as with click @ref --settle). Web only: touch platforms have no hover state, so hover-gated flows there need a different entry point.

Out of scope for agent-device web support:
  Browser runtime debugging, tabs/windows/devtools control, network routing/interception/HAR, storage/cookie management, arbitrary page scripting, downloads/uploads, multi-page orchestration, and agent-browser-specific diagnostics. Use agent-browser directly for those browser-specific workflows.

Rules:
  Do not claim web e2e CI exists unless a project workflow explicitly provides it.
  Do not use native mobile or desktop setup commands such as boot, apps, install, settings, alert, keyboard, perf, logs, or react-devtools for --platform web.
  Keep browser plans session-scoped: open a URL, inspect refs, act on refs/selectors, verify with wait/get/is/snapshot, capture screenshot only when visual evidence is needed, then close. Each --session name is its own browser (cookies and storage) and its own device (agent-browser-chrome:session:p_<name>, or t_<tenant hash>_<name> under tenant isolation so tenants never share a browser): web sessions with different names run in parallel, and the same name in the same tenant conflicts while different tenants may reuse a name. Without --session under local workspace scoping, each workspace uses its own browser and device (agent-browser-chrome:session:w_<workspace scope>); different workspaces can run in parallel, while the same workspace conflicts across daemons sharing a claims directory. A request without a workspace scope (no cwd) uses the default session's browser and device (p_default, or t_<tenant hash>_default under tenant isolation). A name matches case-insensitively and must be 1 to 30 characters of letters, digits, "_" and "-" (1 to 17 under tenant isolation); anything else, including surrounding whitespace or an empty --session "", is refused with web_session_name_invalid.`,
  },
  ...qaReportHelpTopics,
} as const satisfies Record<
  string,
  { summary: string; body: string | ((coreVersion: string) => string) }
>;

function formatCommandListArg(commandName: string, schema: CommandSchema, arg: string): string {
  const optional = arg.endsWith('?');
  const name = optional ? arg.slice(0, -1) : arg;
  const isChoiceLiteral = /^[a-z-]+(?:\|[a-z-]+)+$/i.test(name);
  const isLiteralToken =
    isChoiceLiteral ||
    (schema.usageOverride !== undefined &&
      schema.usageOverride.startsWith(`${commandName} ${name}`));
  if (optional) {
    if (isChoiceLiteral) return `[${name}]`;
    if (isLiteralToken) return name;
    return `[${name}]`;
  }
  return isLiteralToken ? name : `<${name}>`;
}

function buildCommandListUsage(commandName: string, schema: CommandSchema): string {
  if (schema.listUsageOverride) return schema.listUsageOverride;
  const positionals = (schema.positionalArgs ?? []).map((arg) =>
    formatCommandListArg(commandName, schema, arg),
  );
  return [commandName, ...positionals].join(' ');
}

function renderUsageText(): string {
  return renderCliHelpOverview();
}

function renderFullCommandReferenceText(): string {
  const header = `agent-device help commands

Full command catalog. Use agent-device help <command> for exact flags and behavior.
`;

  const commands = listCliCommandNames().map((name) => {
    const schema = getCliCommandSchema(name);
    return {
      name,
      schema,
      usage: buildCommandListUsage(name, schema),
    };
  });
  const commandLines = renderCommandSection(commands);

  const selectionSection = renderFlagSection(
    // "shared by", not "accepted by every": a few catalog commands take a subset (connect has
    // no --udid/--serial, device has no --session) — help <command> states each command's own.
    "Device Selection (shared by device commands; help <command> lists each command's flags):",
    listHelpFlags(DEVICE_SELECTION_FLAG_KEYS),
  );
  const helpFlags = listHelpFlags(GLOBAL_FLAG_KEYS);
  const flagsSection = renderFlagSection('Global Flags:', helpFlags);
  const configSection = renderTextSection('Configuration:', CONFIGURATION_LINES);
  const environmentSection = renderAlignedSection('Environment:', ENVIRONMENT_LINES);
  const examplesSection = renderTextSection('Examples:', EXAMPLE_LINES);

  return `${header}
${commandLines}

${selectionSection}

${flagsSection}

${configSection}

${environmentSection}

${examplesSection}
`;
}

export function buildUsageText(): string {
  return renderUsageText();
}

function renderFlagSection(title: string, definitions: FlagDefinition[]): string {
  return renderAlignedSection(
    title,
    definitions.map((flag) => ({
      label: flag.usageLabel ?? '',
      description: flag.usageDescription ?? '',
    })),
  );
}

// Cap padding from long labels. Outliers use a two-space gap.
const ALIGN_CAP = 26;

function renderAlignedSection(
  title: string,
  items: ReadonlyArray<{ label: string; description: string }>,
): string {
  if (items.length === 0) {
    return `${title}\n  (none)`;
  }
  const columnWidth = Math.max(...items.map((item) => Math.min(item.label.length, ALIGN_CAP))) + 2;
  const lines = [title];
  for (const item of items) {
    const label =
      item.label.length <= ALIGN_CAP ? item.label.padEnd(columnWidth) : `${item.label}  `;
    lines.push(`  ${label}${item.description}`);
  }
  return lines.join('\n');
}

function renderTextSection(title: string, lines: ReadonlyArray<string>): string {
  if (lines.length === 0) {
    return `${title}\n  (none)`;
  }
  return [title, ...lines.map((line) => `  ${line}`)].join('\n');
}

function renderCommandSection(
  commands: Array<{ name: string; schema: CommandSchema; usage: string }>,
): string {
  return renderAlignedSection(
    'Commands:',
    commands.map((command) => ({
      label: command.usage,
      description: command.schema.text.summary,
    })),
  );
}

export function buildCommandUsageText(commandName: string): string | null {
  const topicHelp = buildHelpTopicUsageText(commandName);
  if (topicHelp) return topicHelp;
  const schema = getCommandSchema(commandName);
  if (!schema) return null;
  const usage = buildCommandUsage(commandName, schema);
  const commandFlags = commandHelpFlags(schema);
  const sections: string[] = [];
  if (commandName === 'replay' || commandName === 'test') {
    const coreVersion = readVersion();
    const installCommand = (installation: ReturnType<typeof getReplayPluginInstallation>) =>
      pluginInstallCommand(installation, coreVersion);
    const native = getReplayPluginInstallation('ad');
    sections.push(replayPluginInstallHelp(native, installCommand));
    sections.push(getReplayBackendDeclaration(native, native, installCommand).help.body);
    sections.push(replayPluginInstallHelp(getReplayPluginInstallation('maestro'), installCommand));
    sections.push(
      'For plugin-backed cloud sessions, the daemon loads only the assigned provider package. If it lacks the required replay backend, execution fails with UNSUPPORTED_OPERATION (details.reason: hosted_replay_unavailable).',
    );
  }
  if (commandName === 'connect') {
    sections.push(`Optional provider plugins:\n${providerPluginHelp()}`);
  }
  if (commandFlags.length > 0) {
    sections.push(renderFlagSection('Command flags:', commandFlags));
  }
  const flagsSections = sections.length > 0 ? `\n\n${sections.join('\n\n')}` : '';

  return `Usage:
  agent-device ${usage}

${helpBody(schema.text)}${flagsSections}
`;
}

/** The one-line synopsis of a canonical command name, such as `agent-device fill <target> <text>`. */
export function buildCommandSynopsis(commandName: string): string | null {
  const schema = getCommandSchema(commandName);
  return schema ? `agent-device ${buildCommandUsage(commandName, schema)}` : null;
}

/** `--help` text for a command name or one of its aliases; `null` when neither has any. */
export function resolveHelpTargetUsageText(helpTarget: string): string | null {
  return buildCommandUsageText(normalizeCliCommandAlias(helpTarget));
}

/**
 * Topic-id registry view for conformance tooling: the help benchmark's topic
 * coverage gate enumerates this instead of a hand-maintained list, so adding a
 * topic without benchmark coverage (or an explicit waiver) fails a test.
 */
export function helpTopicIds(): string[] {
  return Object.keys(HELP_TOPICS);
}

function buildHelpTopicUsageText(topicName: string): string | null {
  const topic = HELP_TOPICS[topicName as keyof typeof HELP_TOPICS];
  if (!topic) return null;
  const coreVersion = readVersion();
  const topicBody = typeof topic.body === 'function' ? topic.body(coreVersion) : topic.body;
  const body = topicName === 'commands' ? renderFullCommandReferenceText() : topicBody;
  const related = RELATED_HELP_LINES.filter((entry) => entry.topic !== topicName)
    .map((entry) => `  ${entry.line}\n`)
    .join('');
  return `${withVersionHeader(topicName, body, coreVersion)}

Related:
${related}`;
}

const RELATED_HELP_LINES = [
  { topic: null, line: 'agent-device help <command>   command-specific flags' },
  { topic: 'manual-qa', line: 'agent-device help manual-qa   routine QA loop' },
  { topic: 'workflow', line: 'agent-device help workflow    full automation reference' },
] as const;

// Insert the installed version so the skill router can read it from the topic header.
function withVersionHeader(topicId: string, body: string, coreVersion: string): string {
  const legacyHeader = `agent-device help ${topicId}`;
  if (!body.startsWith(legacyHeader)) return body;
  return `agent-device ${coreVersion} — ${topicId}${body.slice(legacyHeader.length)}`;
}
