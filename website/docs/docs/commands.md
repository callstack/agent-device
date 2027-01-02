---
title: Commands
---

Find the command for a task and what to know before you run it on each platform. Each command's entry starts with a block generated from the CLI itself: its summary, synopsis, and options. The notes after it cover workflows, platform differences, and failure cases.

CLI help matches your installed version and is the exact reference. `agent-device help` lists the workflow and platform guides, and `help <command>` gives one command's exact behavior:

```bash
agent-device help
agent-device help workflow
agent-device help open
```

For persistent defaults and project-scoped CLI settings, see [Configuration](/docs/configuration). For MCP clients, see [MCP server](#mcp-server).

## Common options

<!-- generated:common-options -->

These options are allowed by 5 or more commands, so they are documented here once: `--settle`, `--settle-quiet <ms>`, `--timeout <ms>`, `--depth, -d <depth>`, `--scope, -s <scope>`, `--raw`, `--out <path>`. A command's own entry omits them and names them in its `Also accepts` line. The shared row is the general case: where a command's semantics differ, that command states its own row.

| Option | What it does |
| --- | --- |
| `--settle` | After the action, wait for the UI to go quiet and return the settled diff vs the pre-action tree in the same response (best-effort; never fails the action) |
| `--settle-quiet <ms>` | Settle: quiet window the UI must hold to count as settled (default 500ms; 300ms when the settled tree comes from the iOS simulator snapshot bridge). On iOS, a broad screen replacement such as a modal dismissal is confirmed for at least 1500ms whatever window is asked for, within the --timeout settle deadline; a replacement from a screen the pre-action capture read as presenting nothing, such as a tab switch, gets no 1500ms confirmation and keeps the asked window |
| `--timeout <ms>` | Boot/Open/Prepare: startup budget covering the device boot (and runner preparation for prepare). Replay/Snapshot/Test: maximum wall-clock time for the command or attempt. With --settle: the settle-wait deadline (default 10s) |
| `--depth, -d <depth>` | Snapshot: limit snapshot depth |
| `--scope, -s <scope>` | Snapshot: scope snapshot to label/identifier |
| `--raw` | Snapshot: raw node output |
| `--out <path>` | Output path |

Exact behavior for one command: `agent-device help <command>`.

<!-- /generated -->

## Output and warnings

Put `--json` and `--debug` before the `--` separator. For example, `agent-device type -- --json` types the literal text `--json`. If argument validation fails, that text does not switch the error to JSON.

In text mode, every command prints each response warning as a `Warning:` line after its own output.
`get`, `find`, `clipboard`, and `record` print those lines on **stderr** instead, so
`value=$(agent-device get text …)` captures only the value. With `--json`, warnings stay in
`data.warnings` and no `Warning:` line is printed.

Text from a device or a remote daemon, such as a label or a file path, can hold control characters. The CLI prints them as JSON escapes such as `\u001b`, so printed JSON still parses back to the exact values. MCP structured content keeps the exact values.

## Navigation

```bash
agent-device boot --platform android --device Pixel_9_Pro_XL --headless
agent-device boot --platform ios --pick newest
agent-device shutdown --platform android --device Pixel_9_Pro_XL
agent-device open "https://example.com" --platform ios           # open link in web browser
agent-device open MyApp "myapp://screen/to" --platform ios       # open deep link to MyApp
agent-device open com.example.myapp --platform android --serial emulator-5554 --session my-session --relaunch
agent-device close
agent-device back
agent-device orientation landscape-left
agent-device hardware-button volume-up
agent-device lock-screen lock
agent-device lock-screen status
agent-device fold half-open
agent-device telephony sms 5551234 "Your code is 1234"
agent-device device status --platform android --serial emulator-5554
agent-device device release --stale
agent-device daemon stop --clean
agent-device daemon status --json
```

Boot and shut down:

<!-- generated:command boot -->

Boot target device/simulator.

```bash
agent-device boot [--headless] [--pick newest] [--timeout <ms>]
```

| Option | What it does |
| --- | --- |
| `--headless` | Boot: launch Android emulator without a GUI window |
| `--pick newest` | Boot: when several equally preferred matches are all shut down, boot one (mobile over TV, newest OS, then name) instead of failing; booted ties still fail |

Also accepts: [common options](#common-options): `--timeout <ms>`.

Supported targets: [Get the device ready and boot simulators and emulators](/docs/capabilities#apps-and-devices).

Exact behavior: `agent-device help boot`.

<!-- /generated -->

<!-- generated:command shutdown -->

Shutdown target simulator/emulator.

```bash
agent-device shutdown
```

Supported targets: [Shut down a simulator or emulator](/docs/capabilities#apps-and-devices).

Exact behavior: `agent-device help shutdown`.

<!-- /generated -->

- `open` boots the device when needed, so you mainly need `boot` when you want a device ready without an app.
- When several shut-down devices match equally, `boot` fails with `AMBIGUOUS_MATCH`. Add `--pick newest` to choose one; it never picks between booted or provider devices.
- `shutdown` refuses a device that an active session uses. End that session with `close --shutdown` first. On [Limrun](/docs/limrun#create-and-delete-an-instance), `shutdown` deletes an instance that agent-device created, or releases an attachment to an existing one.
- A never-booted iOS Simulator can take minutes to boot. If the `--timeout` runs out, the command fails with `boot_timeout` and the device keeps booting, so a retry finds it further along. See [Sessions](/docs/sessions#wait-for-a-slow-or-busy-device).
- On macOS, the Android emulator window opens behind the focused app. This is best-effort: the emulator can still take focus if the focused app cannot be read, or if its window appears after the startup budget runs out.

Select a device:

- `--platform apple` covers iOS, tvOS, and macOS. Add `--target mobile|tv|desktop` to choose phone or tablet, TV, or desktop targets.
- With no `--device`, `--udid`, or `--serial`, a command that needs one device prefers virtual over physical and booted over offline devices. If several still tie, such as two booted emulators, it fails with `AMBIGUOUS_MATCH` and lists the candidates. When only stopped iPhone simulators tie and no iPhone or iPad is connected or booted, an `open --platform ios` without a lease or a proxy boots the one with the newest iOS version and names it. Commands inside a session use the session's device.
- Commands without `--session` use an implicit session for your worktree and platform. For named sessions and `--session-lock`, see [Sessions](/docs/sessions).

#### Run an Android app with apksim (experimental)

The `apksim:<instance>` serial selects Google's simulator. For the separate [aglose/apksim](#use-agloseapksim-over-adb) project, use its ADB serial.

Install Google Android CLI 1.1.17205650 or later on your PATH. Agent Device ignores the deprecated
`android` command in the SDK `tools` directory. Agent Device sets
`ANDROID_CLI_APKSIM=1` for the experimental simulator. Select a local instance with
`--platform android --serial apksim:<instance>`. Use the same `serial` value in the Node SDK
or MCP. Run only APKs you trust. The app executes on the daemon host. Use the local Unix socket transport and a short state directory. HTTP, TCP and leased requests cannot use APKSim.

```bash
agent-device open ./app.apk --platform android --serial apksim:demo --session demo
agent-device snapshot -i --session demo
agent-device keyboard status --session demo
agent-device screenshot demo.png --session demo
agent-device close --session demo
```

Each instance keeps its packages and data under `~/.apksim/run`. Use letters, digits, underscores,
dots and hyphens in its name. Start with a letter, digit or underscore. Numeric-only suffixes select ADB TCP ports. Discovery hides APKSim ADB endpoints and refuses direct selection of those endpoints.
`devices` lists your instances, running and stopped, after the ADB devices.
Each line shows the `--serial` value to use.
An instance counts as booted when it answers `ping`.
Without ADB, `devices` still lists your instances. A daemon policy that names devices lists only the instances it names. If ADB fails, `devices` without `--platform` still lists them, and with `--debug` the request record names the failure (`android_adb_inventory_failed`). `devices --platform android` reports the ADB failure.
HTTP, TCP and leased requests do not see them.
No command selects an instance without its serial, and `--device` does not match its name.
If your own script picks the first booted Android device from the list, skip Android rows with `kind: "simulator"`, because their apps run on your computer.
`boot` prepares the package store. The simulator has no home screen and starts
its process at `open`. Plain `close` stops the process this daemon launched. If the daemon
has exited and left an orphaned instance, use `daemon stop --clean` to quit its owned instances. For manual recovery, run `ANDROID_CLI_APKSIM=1 android apksim -- ctl demo quit`
with your instance name.

If another process already runs the app on the instance, a plain `open <package>` attaches to it
without a restart. Then `open <url>` and `open <package> <url>` deliver links to it. Before that,
`open <package> <url>` fails with `DEVICE_IN_USE` and sends nothing. A URL alone cannot attach.
`close` of that session and `daemon stop` leave the app running. While attached, `install`,
`reinstall`, `--relaunch`, launch arguments and other packages fail with `DEVICE_IN_USE`.
If its owner restarts the app, interactions that use the old attachment fail with reason
`android_apksim_attachment_stale`. Run `open <package>` again to attach to the restarted app. While the app is stopped, `open` fails with the retriable reason
`android_apksim_attached_app_stopped` and starts no second copy. To launch the app with Agent Device
instead, `close` the session first.
An app that another agent-device daemon launched, or is launching, stays with that daemon, so `open`
fails with `DEVICE_IN_USE`.

Use `install` with a local APK, then `open` with its package name. To reset one app, use
`reinstall <package> <apk>` or add `--launch-args=--fresh` to `open`. Launches default to
headless. Add `--launch-args=--window` for a window or `--launch-args=--profile=tablet`
for a built-in profile.

To start the app with intent extras, give each word in its own `--launch-args`. APKSim reads
`--es KEY VALUE` for a string, `--ez KEY true|false` for a boolean and `--ei KEY INT32` for an
integer. `open` returns `INVALID_ARGS` for an extra with a missing key or value, or with a value
of the wrong type. Other extra types return `UNSUPPORTED_OPERATION`.

```bash
agent-device open dev.example --platform android --serial apksim:demo --session demo \
  --launch-args=--es --launch-args=route --launch-args=settings \
  --launch-args=--ez --launch-args=onboarded --launch-args=true
```

Use `open <package> <url>` to open a link. After the app is open, `open <url>` is enough.
A running app that Agent Device launched or attached to receives the link without a restart. If no app
runs on the instance and the session is not attached, `open <package> <url>` starts it. If an attached app
is stopped, wait for its owner to restart it, then attach again.
Agent Device opens the link only in that app, never in a browser on your Mac.
If the app has no activity for the link, `open` fails with reason `android_apksim_link_not_opened`.
Intent extras cannot be combined with a link, and `open` returns `INVALID_ARGS` for them.
APKSim does not verify App Link domains, so a link that opens here can still open a browser on a device.
`open` can return before a running app shows the linked screen. Use `wait` for something on that screen.

Snapshots include virtual views published by APKSim. Use `press`, `longpress`, `swipe`, `scroll`, `fill`,
`type`, `back`, `keyboard status`, `keyboard dismiss`, and `keyboard enter` through the control socket.
Status reports whether the active editor requests the keyboard. Dismiss moves focus with Tab
up to twice. If an editor still requests the keyboard, dismiss returns `UNSUPPORTED_OPERATION` with reason `keyboard_dismiss_unavailable`.
Use `orientation`
with a fixed rotation.
Use `settings appearance light|dark|toggle` to change the color mode.
The command waits up to two seconds for the app to redraw.
If the app is still redrawing then, the command succeeds with the message `The app has not finished redrawing.`
Take a snapshot after it to check the screen.
The mode returns to the default whenever the app process restarts. For an app that Agent Device launched, that is after `close`, `open --relaunch`, or `open` with `--launch-args` or `--activity`.
An attached app keeps the mode after `close`, until its owner restarts it.
An app that sets its own theme ignores it.
Other settings return `UNSUPPORTED_OPERATION`. Device features such as fingerprint simulation and screen recording
return `UNSUPPORTED_OPERATION`.

Use `logs start` after `open` to save the app's log.
The file starts with the lines the running app already wrote.
The stream attaches again when you relaunch the app.
Agent Device leaves out the two simulator log tags, `droidsim-ctl` and `droidsim-ime`, that repeat the text you type.
The app can still log that text itself.
`network dump` is not available on apksim.

After an app that Agent Device launched crashes, commands fail with reason `android_apksim_app_crashed`.
The hint and `details.crashReportPath` name the crash report, and `logs doctor` shows the same path.
Later commands name only the crash of the app that the last successful `open` started.
If an `open` fails because the app crashed, only that `open` names the report.
The report holds stack traces and the last log lines, which can include text you typed.
If `logs start` ran before the crash, `logs read` also shows the stack trace of a Java crash.
Run `open <package>` to start the app again.
After an attached app crashes, interactions fail with reason `android_apksim_control_unavailable`.
Agent Device does not name a crash report for that app.

#### Use aglose/apksim over ADB

[aglose/apksim](https://github.com/aglose/apksim) runs the APK on your computer. Only run trusted APKs.
For this local setup, install it on an Apple Silicon Mac with `brew install aglose/apksim/apksim`.
Start it in one terminal with a fresh data slot group. Keep that process running.

```bash
apksim --headless --adb auto --data-slots demo01 ./app.apk
```

`agent-device devices` lists the instance as kind `device`, like a physical phone.
Always pass the serial when you open the app so you select the correct worker.

In another terminal, replace `localhost:62331` with the address printed by that launch and
`com.example.myapp` with the APK's package name.

```bash
serial=localhost:62331
adb connect "$serial"
adb -s "$serial" get-state
```

Continue only if the command prints `device`.

```bash
agent-device open com.example.myapp --platform android --serial "$serial" --session demo01
agent-device snapshot -i --session demo01
agent-device screenshot demo01.png --session demo01
```

Close the session and disconnect only that serial. Stop the simulator in the first terminal with Ctrl+C.

```bash
agent-device close --session demo01
adb disconnect "${serial:?}"
```

### Device claims and the daemon

<!-- generated:command device -->

Inspect and recover enforced local device ownership without a daemon.

```bash
agent-device device status|release [--platform <platform>] [--udid <udid>] [--serial <serial>] [--stale]
```

| Option | What it does |
| --- | --- |
| `--stale` | Device status: show only claims with a provably stale owner |

Exact behavior: `agent-device help device`.

<!-- /generated -->

<!-- generated:command daemon -->

Stop a local daemon or show the providers it registered.

```bash
agent-device daemon stop [--clean] [--state-dir <path>] | daemon status [--state-dir <path>]
```

**`daemon stop`**

| Option | What it does |
| --- | --- |
| `--clean` | Daemon stop: remove retained runner processes and leases after stopping |

**`daemon status`**

Reads no options.

Exact behavior: `agent-device help daemon`.

<!-- /generated -->

- Each session claims its device. When another owner holds the claim, `open` fails with `DEVICE_IN_USE` and one of these reasons: `DEVICE_CLAIM_LIVE_OWNER`, `DEVICE_CLAIM_RECOVERY_PENDING`, or `DEVICE_CLAIM_OWNER_UNCERTAIN`. Nothing reached the device. If the device rebooted after the claim was taken, `open` takes the claim instead and reports the release in `warnings`. To wait for a held device, pass `open --wait <ms>`. See [Sessions](/docs/sessions#release-a-device-another-session-or-workspace-holds).
- `device status --json` shows whether a new session can take each device now (`acquirable`) and what blocks it (`blockedBy`). It does not contact the daemon or run recovery, so `open` can still decide differently.
- `device release --stale` clears a claim only if its owner is reclaimable: its process exited, or a newer daemon replaced it, even if the replaced daemon still runs. The claim stays while that owner's resources don't settle. It refuses every other owner.
- A command that needs the local daemon starts it when none runs. A daemon from another version is replaced only when it holds no work. Otherwise the command fails with `daemon-busy`. A daemon from a release too old to report its work fails with `daemon-incompatible`. End it deliberately with `daemon stop`. Node.js clients can choose differently; see [Daemon lifecycle](/docs/client-api#daemon-lifecycle).
- `daemon stop --clean` also removes the Apple runner processes and leases that daemon kept.
- On Windows, `daemon stop` force-terminates the daemon at once (`mode: "forced"`, `cleanupConfidence: "unknown"`) rather than waiting for an in-process teardown.
- On macOS, `daemon stop` can refuse a daemon that an older build started, with `details.terminationReason: identity-unverified`. Stop it with the build that started it, or send `SIGTERM` to its recorded PID. Do not run an older and a newer build on one macOS host: device claims and runner leases are shared by the host.
- `daemon stop` refuses a daemon that a host process embeds (`daemon-owner-embedded`). Only internal hosts can create embedded runtimes. The CLI cannot stop a live embedded runtime. For the other refusals, see [Daemon lifecycle](/docs/client-api#daemon-lifecycle).
- `daemon status` reads the daemon's record without contacting it, including each registered provider and why a plugin failed to register. See [provider plugins](/docs/plugins). On a Mac it also shows the macOS app backend the daemon uses (`macOsAppBackend` in `--json`).
- A `--state-dir` or `AGENT_DEVICE_STATE_DIR` must be a private directory of your own account. agent-device refuses one that another account owns or can write. See [Supported environment variables](/docs/configuration#supported-environment-variables).

Open apps and links:

<!-- generated:command open -->

Open an app, deep link or URL, save replays.

```bash
agent-device open [appOrUrl] [url] [--activity <component>] [--launch-console <path>] [--launch-args <arg>] [--test-ime] [--no-test-ime] [--save-script [path]] [--force, --overwrite] [--no-record] [--relaunch] [--no-snapshot] [--timeout <ms>] [--wait <ms>] [--surface app|frontmost-app|springboard|desktop|menubar] [--metro-host <host>] [--metro-port <port>] [--bundle-url <url>] [--no-metro-reverse] [--launch-url <url>] [--os <version|range>] [--image-tag <tag>] [--device-mode <slim|full>] [--device-baseline <name>] [--device-needs <feature,...>] [--physical]
```

Aliases: `launch`, `relaunch`.

| Option | What it does |
| --- | --- |
| `--force, --overwrite` | Overwrite an existing --save-script target instead of refusing |
| `--os <version\|range>` | Proxy lease: OS version or range the backend picks the device by (Android: API level); refused without such a backend |
| `--image-tag <tag>` | Proxy lease: Android system image tag the backend picks the device by; refused without such a backend |
| `--device-mode <slim\|full>` | Proxy lease: iOS simulator mode (slim or full) the backend leases; refused without such a backend |
| `--device-baseline <name>` | Proxy lease: saved device state (baseline) the backend restores on the leased device; refused without such a backend |
| `--device-needs <feature,...>` | Proxy lease: slim simulator features to keep running, for example push,contacts; refused without such a backend |
| `--physical` | Proxy lease: ask the backend for a physical device instead of a simulator or emulator; refused without such a backend |
| `--surface app\|frontmost-app\|springboard\|desktop\|menubar` | Session surface for open: iOS supports app\|springboard; macOS supports app\|frontmost-app\|desktop\|menubar; Linux supports app\|desktop\|frontmost-app (defaults to app) |
| `--metro-host <host>` | Session-scoped Metro/debug host hint |
| `--metro-port <port>` | Metro port. On open with a local daemon, a port alone verifies this project and forwards localhost on Android ADB and Limrun iOS until close or disconnect |
| `--no-metro-reverse` | open: verify this project on localhost and use your existing route without creating a forward |
| `--bundle-url <url>` | Session-scoped bundle URL hint |
| `--launch-url <url>` | Session-scoped deep link / launch URL hint |
| `--test-ime` | open/test/replay: activate the headless Android test IME for deterministic Unicode text entry (default on for emulators; opt-in on real devices; on test/replay it applies to the sessions the flow opens) |
| `--no-test-ime` | open/test/replay: keep the real Android keyboard even on emulators (opt out of the headless test IME; on test/replay it applies to the sessions the flow opens) |
| `--activity <component>` | Android launch activity (package/Class, .Class, or Class) or HarmonyOS ability name; not for URL opens |
| `--launch-console <path>` | open: capture the initial local or Limrun iOS simulator launch console window to a file |
| `--launch-args <arg>` | open: repeatable launch argument forwarded verbatim to the platform launch command (iOS app process args; Android adb shell am start args; HarmonyOS aa start args, each a plain word of letters, digits, and _@%+=:,./-). Linux and macOS reject the flag. |
| `--no-post-gesture-stabilization` | Scroll, swipe, gesture swipe, open: skip the movement check and the stabilization wait that follow a gesture, and on a local iOS simulator the first-screen wait after an app launch; use it only when your own polling verifies the screen |
| `--save-script [path]` | Arm evidence capture on open, publish the armed recording on close; close --save-script alone (without an armed open) is rejected — start with open --save-script, or use session save-script mid-session. Optional custom output path. On Windows, absolute paths need a drive letter or ordinary UNC share. |
| `--relaunch` | open: terminate app process before launching it |
| `--no-snapshot` | open: skip the interactive snapshot that an open with an app, URL, surface, or relaunch returns |
| `--no-record` | Do not record this action |
| `--wait <ms>` | Open: limit the wait for a busy device or expired session cleanup to n ms |

Also accepts: [common options](#common-options): `--timeout <ms>`.

Supported targets: [Open and close apps, URLs, and deep links](/docs/capabilities#apps-and-devices).

Exact behavior: `agent-device help open`.

<!-- /generated -->

<!-- generated:command close -->

Close an app or end the session.

```bash
agent-device close [app] [--save-script [path]] [--force, --overwrite] [--shutdown]
```

| Option | What it does |
| --- | --- |
| `--force, --overwrite` | Overwrite an existing --save-script target instead of refusing |
| `--save-script [path]` | Arm evidence capture on open, publish the armed recording on close; close --save-script alone (without an armed open) is rejected — start with open --save-script, or use session save-script mid-session. Optional custom output path. On Windows, absolute paths need a drive letter or ordinary UNC share. |
| `--shutdown` | close, disconnect: also shut down the session device where supported; a Limrun instance agent-device created is deleted with its data, an attached one keeps running. close also releases a lease or attachment kept on close |

Supported targets: [Open and close apps, URLs, and deep links](/docs/capabilities#apps-and-devices).

Exact behavior: `agent-device help close`.

<!-- /generated -->

- `open <app>`, `open <url>`, `open <app> <url>`, and `open --surface <surface>` return the interactive snapshot of the opened screen, as `snapshot -i` prints it. This includes a reopen, an app switch, and `--relaunch`. Pass `--no-snapshot` (`snapshot: false` in MCP and the Node client) when you discard the tree. An `open` with no target sets up the device and session only.
- If the initial capture fails, `open` still succeeds and reports `initialSnapshotError` and a warning. When the platform confirms the app stopped, `initialSnapshotError.details.reason` is `app_exited_after_launch`. On iOS and iPadOS simulators on this machine, the warning and `initialSnapshotError.details.exitReason` can also show the fatal error of the app, if the system logged one. On Android 11 or later, `open` also reports this reason, without a snapshot, when the capture does not show the app and the system recorded that this launch ended. This includes an app that crashed on start while Android still shows its crash dialog. If the app crashes before its first activity starts, this needs an `open <app>` without launch arguments. `open` does not close the dialog. Follow any diagnostic command in the warning. An exit alone does not prove a crash. If the app is running or its state is unknown, retry with `snapshot -i`.
- On Android, `open <package>` starts the activity that Android's launch intent names: the `INFO` activity if the app has one, else its first `LAUNCHER` activity. On TV, the first `LEANBACK_LAUNCHER` activity comes first. It does not show the app chooser. The result names the app's other launcher activities (`otherLauncherActivities`); open one with `--activity`. On a device that cannot list activities, such as Android 6, `open` launches the package and Android picks the activity.
- `open <url>` opens deep links on Android and iOS, and `open <app> <url>` opens a deep link in that app on iOS. For macOS, see [Desktop targets](#desktop-targets).
- On iOS devices, `http(s)://` URLs open in Safari when no app is active. Custom-scheme URLs need an active app.
- Remote daemons refuse `file:` URLs with `REMOTE_HOST_INPUT_DENIED`. Serve local content over HTTP(S) instead.
- On a local iOS Simulator, the first capture after `open` waits for the app's first screen. If the wait ends first, the snapshot warns with `postGestureOutcome.kind: "loading"` or `"unsettled"`. Run `snapshot -i` or `wait text <expected>` before you act. An app whose first screen has no labeled controls, such as a game canvas, always waits the full time; pass `--no-post-gesture-stabilization` to skip the wait.
- `open --wait <ms>` waits for a device that another session holds. A claim held by another workspace is not waited for: `open` returns the recovery command at once. `install` and `reinstall` never wait.
- If an app on an iOS simulator shows an empty accessibility tree after an earlier XCTest session, run `open <app> --relaunch`, which prints a fresh snapshot.
- On iOS simulators, `open` marks the keyboard's swipe-typing introduction and multilingual keyboard tip as shown before it launches the app, so neither sheet covers the keyboard on the first text entry. A failed write is logged and does not stop the launch.
- From the project directory, run `agent-device open com.example.app --metro-port 8085`. The client checks the local server’s `/status` and `X-React-Native-Project-Root`. Android USB devices, emulators and Limrun Android use ADB reverse. Limrun iOS uses one destination tunnel without inspection. The app connects to `localhost:8085`. A detected Expo development client receives a launch URL. Bare React Native apps receive the server setting. On an Android device where `run-as` cannot drop privileges for any app, start the forward with `--metro-port 8081`. A later `open` in the same session can reuse that active forward without repeating the flag. Both use the default port, skip the settings write and report `data.metroPreferencesNotWritten`. Other ports fail with `UNSUPPORTED_OPERATION` and reason `android_run_as_unavailable`. A successful forward adds `data.metroForwardedPort` to JSON output. Use `--no-metro-reverse` to keep local verification and manage routing yourself. An explicit `--metro-host` or `--bundle-url` bypasses automatic forwarding.
- Android React Native: `open --relaunch` needs an installed package name, not an APK path. For Metro-served JS changes, run `metro reload` instead.
- `--metro-host`, `--metro-port`, `--bundle-url`, and `--launch-url` apply to the app that `open` opens. A later `open` without these flags applies them again only when it opens the same app. It opens another app, such as a system app, without them. An `open` that passes these flags for another app also removes the earlier hints from the app an earlier `open` applied them to.
- An `open` that launches a stopped Android emulator and then fails without publishing a session settles that launch only once discovery named the emulator’s serial: the failed open then attempts to stop it, so a later `close` never learns the failed `open` booted it. The stop itself is attempted within 3 seconds after the failure. The failed open's own error stays the reported error and carries `error.details.failedOpenEmulatorCleanup`: `stopped`, `kept_running` with `failedOpenEmulatorCleanupReason` (`daemon-policy-denied` when [daemon policy](/docs/remote-proxy#restrict-what-clients-can-do) denies `device-shutdown`, `device-in-use` when another session or claim took the booted device, or is in the middle of taking it, `no-process-identity` when the launch's start time could not be read), or `not_confirmed`. An emulator that was already running is never stopped. While the emulator is still booting, the failure's reason decides instead and no `failedOpenEmulatorCleanup` is reported: a boot that ran out its `--timeout` leaves the emulator booting, as above. A failure after discovery named the emulator — such as a boot probe that failed inside the budget — stops the process the boot launched under the claim-lock check below; a failure or cancellation before discovery named the serial keeps the emulator running, because there is no ownership to check, and the `android_emulator_launch_stop_deferred` diagnostic records the deferral. That emulator outlives this failed request, which keeps no session for it, so the request's `close` cannot stop it — and another client may have claimed the device in the meantime. After checking that no other session or claim holds it, stop it manually — from its emulator window, or by its serial, which `agent-device devices` lists once the emulator is visible. On every route that readies an Android emulator, that stop happens only after checking, under the device's claim lock, that no other session or claim owns the emulator. A launch another client took between the launch and the failure is left running: that client is using it. The emulator is signaled only while the recorded start time and the launched AVD still name the process, and a launch is reported stopped only on that proof; a launch the check kept, the stop could not confirm, or ownership could not be answered for is recorded in the `android_emulator_launch_stop` diagnostic with its outcome (`kept_running` or `not_confirmed`) and, when kept, the reason (`device-in-use`, `daemon-policy-denied`, or `ownership-unanswered`). A boot failure on a daemon whose policy denies `device-shutdown` leaves that process running too.
- ADB-backed Android: `open settings --relaunch` restarts the app that the intent opened. It fails when the intent matches more than one activity.
- `close` stops the local Apple simulator or Android emulator that session's `open` booted, and reports it in `data.shutdown` — the same field `close --shutdown` reports. A device that was already running when the session opened keeps running unless you pass `--shutdown`. For an Apple simulator, the proof that `open` booted it is that open's own boot step performed the boot. When something else booted the simulator first, such as a concurrent `xcrun simctl boot`, plain `close` leaves it running and reports `boot-owner-unverified` in `warnings`. For an Android emulator, that stop is owed to the emulator process the session's `open` launched, which `close` checks first; when that process is gone or the host cannot answer for it, plain `close` leaves the emulator running and reports why in `warnings`. `close --shutdown` skips that check and stops the emulator anyway, then confirms the process its `open` launched exited; when the session recorded no emulator process, such as a session on an already-running emulator, there is no process to confirm and the command returns once the device was asked to stop. A daemon whose policy denies `device-shutdown` stops nothing: `close --shutdown` fails with `UNAUTHORIZED` and `error.details.reason: DAEMON_POLICY_DENIED`, and a plain `close` succeeds and says in `warnings` that it left the device running. Plain `close` never stops a physical or provider-owned device. Explicit provider shutdown follows the provider release action; with [Limrun](/docs/limrun), it can delete an instance.
- When `close` or `open --relaunch` runs `am force-stop` on ADB-backed Android, it checks that the app has left the foreground before and after waiting for its stopped processes to exit. Each of these three waits has its own 10-second polling deadline. A foreground probe already in flight can finish after its deadline, so the command can take longer. If a wait expires, the command fails with `android-app-close-timeout`. If the command cannot list the app's processes, it fails with `android-process-probe-unavailable`. If that happens before the stop, the app keeps running. If `adb devices` returns a valid list that omits the session’s serial, plain `close` can still end that local session and release its claim. An empty list counts if ADB returned it successfully.
- To diagnose an Android foreground-close timeout (`details.phase: foreground`), inspect `details.foregroundObservations` and `details.initialProcessCount` in the JSON error. The observations retain at most the last five probes: `startMs` and `endMs` are milliseconds from the start of the foreground check, `remainingMs` is the budget left when the probe ends, and `result` is `target`, `other`, or `unknown`. The process count is read before force-stop. In the [session request log](/docs/sessions#find-a-sessions-logs-and-artifacts), the `android_close_foreground_fence` diagnostic records this history as `data.observations` with `data.initialProcessCount`. If a foreground probe throws, that diagnostic also retains the history with an `error` result for the failed probe; the command reports the probe failure.
- On HarmonyOS, `open` reads the foreground app after the launch dispatch, for up to 5 seconds. When the opened app never holds the foreground, the open succeeds and `warnings` name it `open-not-foreground` with the app that holds the foreground, or the fact that no mission is foreground. A lock screen is a typical cause: unlock the device, then run the open again. When no read of the mission list succeeds in that budget, the warning says the probe could not read the device instead, and claims nothing about the app: check the device connection.
- If a session holds a device claim and `close` cannot confirm its remaining cleanup, it keeps the session and its claim. Run `close` again with the same options to release the device, without `--save-script` if the first attempt saved the script. The same applies when `open --relaunch` cannot confirm its effects.

Simulator launch prompt:

- When a URL raises an `Open in "<App>"?` prompt for a scheme the session app owns, `open` taps **Open** and returns `launchConfirmation: "accepted"`. This applies to `open <app> --launch-url <url>`, `open <app> <url>`, and `open <url>` on a session where an earlier `open` named the app. It reads the prompt in the Simulator's language. On a tvOS Simulator, if no prompt appears and the target stays stopped, `open` fails with `launch_confirmation_unanswered`. If the runner cannot confirm the launch, `open` reports `launchConfirmationProbeFailure` with a warning and skips its initial snapshot. If the prompt appears, `open` reports it unanswered instead of answering it — the tvOS runtime does not ship the wording `open` recognizes — so answer it with `alert accept --label "<open button>"`; on tvOS that press happens only when the button holds focus, the way tvOS activates controls, and refuses with a focus hint otherwise.
- `open <url>` does not answer the prompt when no earlier `open` named an app, including when an earlier URL open or a snapshot attach bound the session's app. Read its buttons with `alert get`, then run `alert accept --label "<open button>"`. Plain `alert accept` ranks English labels only, so it refuses the prompt in another language.
- If another alert replaces the prompt before `open` taps it, `open` taps nothing and returns `launchConfirmationReason: alert-unrecognized`.
- `launchConfirmation: "unanswered"` leaves the prompt on screen. For `launchConfirmationReason: url-owner-unresolved`, answer it with `alert accept --label "<open button>"`. For `alert-unrecognized`, read it with `alert get` first: it can be the app's own alert, such as a permission prompt.
- `launchConfirmationProbeFailure` means `open` could not tell whether a prompt is up. If the value is `unsupported`, check the Simulator for a prompt before you retry. Otherwise, check with `alert get`.
- `launch_confirmation_unanswered` means the app did not start after the prompt, or the prompt stayed up. Read its buttons with `alert get`, then answer it with `alert accept --label` or `alert dismiss --label` and the button's label.
- `launch_confirmation_foreign_app` means another app owns the scheme (`details.foreignAppBundleId`). Dismiss the prompt with `alert dismiss --label "<cancel button>"` and pass a URL that your app handles.
- `ios-simulator-openurl-timeout` means the Simulator did not answer the URL hand-off. It may still have received the URL, so check the screen, then retry or answer the prompt with `alert accept --label "<open button>"`.
- A prompt that appears after `open` saw the app is not answered. Use `alert accept --label "<open button>"`.

Back, orientation, and hardware buttons:

<!-- generated:command back -->

Navigate back in the app or system.

```bash
agent-device back [--in-app|--system] [--settle]
```

| Option | What it does |
| --- | --- |
| `--in-app` | Back: use app-provided back UI when available; on iOS, the one hittable navigation bar back button, confirmed by a bar change, else the verified left-edge back swipe |
| `--system` | Back: use system back input or gesture when available; on iOS, the same back as --in-app |

Also accepts: [common options](#common-options): `--settle`, `--settle-quiet <ms>`, `--timeout <ms>`.

Supported targets: [Back](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help back`.

<!-- /generated -->

<!-- generated:command home -->

Go to the device home screen.

```bash
agent-device home
```

Supported targets: [Home](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help home`.

<!-- /generated -->

<!-- generated:command app-switcher -->

Open the device app switcher.

```bash
agent-device app-switcher
```

Supported targets: [App switcher](/docs/capabilities#apps-and-devices).

Exact behavior: `agent-device help app-switcher`.

<!-- /generated -->

<!-- generated:command orientation -->

Set device orientation.

```bash
agent-device orientation <portrait|portrait-upside-down|landscape-left|landscape-right|auto>
```

Supported targets: [Set screen orientation](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help orientation`.

<!-- /generated -->

<!-- generated:command action-button -->

Press the iPhone, iPad, or Apple Watch Ultra Action Button.

```bash
agent-device action-button
```

Supported targets: [iPhone Action Button](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help action-button`.

<!-- /generated -->

<!-- generated:command shake -->

Shake an iOS simulator or Android emulator.

```bash
agent-device shake
```

Supported targets: [Shake](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help shake`.

<!-- /generated -->

<!-- generated:command hardware-button -->

Press a phone hardware button once.

```bash
agent-device hardware-button <volume-up|volume-down|power|mute|sleep|wake|media-play-pause|media-next|media-previous|media-rewind|media-fast-forward>
```

Supported targets: [Phone hardware buttons](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help hardware-button`.

<!-- /generated -->

<!-- generated:command lock-screen -->

Lock, unlock, or read the lock state of the device screen.

```bash
agent-device lock-screen <lock|unlock|status>
```

Supported targets: [Lock screen](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help lock-screen`.

<!-- /generated -->

- `back` uses the app's own back navigation: the back key on Android, the visible back control on macOS, and the Menu button on tvOS. On macOS, an app with no back control by identifier or "Back" label refuses with `in_app_back_control_unavailable` and nothing is pressed; press the app's control by its ref.
- iOS has no system back. `back` presses the navigation bar's system back button when it finds exactly one, and otherwise swipes from the left edge. It never presses a custom "Back" button, and it does not dismiss a modal or sheet: press that screen's Close or Cancel control. On Android, system back also closes dialogs.
- `back_swipe_no_change` means the swipe did not change the screen. `details.dismissControls` lists the Back, Close, and Cancel buttons at the top of the app window as selectors, for example `agent-device press 'role=button label="Close"'`. `back` never presses them itself, because they can discard a draft.
- `back_swipe_unverified` means `back` cannot tell whether it navigated, for example because the screen kept changing. Check with `snapshot`. When the back button was pressed and only the navigation bar title changed, `details.barTitleBefore` and `details.barTitleAfter` give the title. The screen may have popped, or it may have refused to close and changed its own title.
- `back_swipe_not_dispatched` means nothing reached the device, so a retry is safe. `back` also answers this when it finds no back button to press in an iPadOS 26 or later window that you can resize and that does not fill the screen. A retry there answers the same: press the app's own back or close control by its ref, or make the window fill the screen.
- An app with a left-edge drawer can open the drawer instead of going back. When the app shows its own back or close control, press it by its ref.
- `back --system` sends system back: the Android back key or the tvOS Menu button. macOS has no system back and refuses it. visionOS refuses `back`.
- `orientation` works on iOS and Android mobile targets only. On ADB-backed Android, it turns auto-rotate off, and the lock stays after the session ends. `orientation auto` gives rotation back to the sensor on ADB-backed Android only. An iPhone Duo refuses `portrait-upside-down`.
- `action-button` reports that the press was sent, not what it triggered. A model without the button fails with `hardware_control_unavailable` and nothing is pressed. Simulators run no Shortcuts or App Intents, so verify the outcome on a physical iPhone.
- `shake` works on iOS simulators and local Android emulators, not on Android TV or remote providers. On iOS, the app gets a motion-shake event but no accelerometer data, so an app that detects shakes through CoreMotion does not see it. Take a snapshot to see what the app did.
- On Android, `shake-rest-acceleration-unreadable` means the emulator console returned no accelerometer reading, so nothing was sent. `shake-console-refused` after a swing means the accelerometer may not be back at rest. Check with `adb emu sensor get acceleration`.
- `hardware-button` presses a key once and reports the press, not what the OS did with it. Android presses every key. A physical iPhone or iPad presses volume only, iOS simulators refuse every key, and TV targets point you to `tv-remote`.
- On Android, `power` toggles the screen. After a press that turns the screen off, later commands can hit a locked screen; use `hardware-button wake`, or `lock-screen unlock` to dismiss the lock screen too.
- `lock-screen` returns once the device reports the lock state, in `state`. `lock` leaves a locked screen alone. Android verifies with the keyguard state that `dumpsys window` reports. On a device with a PIN, pattern, or password and "Power button instantly locks" off, the keyguard appears only after "Lock after screen timeout", so `lock` waits that long too: at least 5 s, which Android applies even to a shorter setting, and at most one minute. iOS simulators verify with SpringBoard's lock state and, for `lock`, a lock screen surface. On iOS, a dark screen is woken with the lock button first: `unlock` then swipes up and needs the screen on, and `lock` presses again if the screen woke unlocked. `unlock` lands on the app that was in front, not on the Home Screen. On Android it always sends the wake event, which leaves a screen that is on unchanged.
- `lock-screen status` reports `state: locked` or `state: unlocked` and changes nothing. It reads the same state that `lock` and `unlock` verify against: the keyguard state from `dumpsys window` on Android, and SpringBoard's lock state on iOS simulators, which `notifyutil` reads inside the simulator without the XCUITest runner. On iOS, a dark screen that is not locked is `unlocked`. A state the device does not report is an error, never `unlocked`: on Android, `lock-screen-state-unreadable`.
- The session app is not activated, so check the result with `screenshot`. On iOS, an app-scoped command such as `snapshot` brings the session app back to the front, which can dismiss the lock screen.
- `lock-screen unlock` never enters a credential. A PIN, pattern, password, or passcode lock fails with `lock-screen-secure`; on Android nothing is sent (`dispatched: no`). `lock-screen-unverified` means the device still reports the previous state. On Android, `lock` on a screen lock set to None fails with `lock-screen-disabled` and sends nothing (`dispatched: no`), because there is no lock screen to show. `lock-screen-state-unreadable` means `dumpsys` reported no keyguard state or no lock type for the foreground user, and nothing was sent.

Fold a foldable device:

<!-- generated:command fold -->

Fold or unfold a foldable iPhone simulator or Android emulator.

```bash
agent-device fold [closed|half-open|open] [--keyframes <json>]
```

| Option | What it does |
| --- | --- |
| `--keyframes <json>` | Fold: timed {atMs, angle} keyframes; final atMs is motion duration (up to 60000ms) |

Supported targets: [Foldable pose](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help fold`.

<!-- /generated -->

- `fold closed|half-open|open` sets the pose of an iPhone Duo simulator or a foldable Android emulator, such as `pixel_9_pro_fold`. It reports the pose only after the device confirms it. Physical devices are refused.
- Take a new snapshot after every fold, even a failed one. Refs and coordinates from before it are stale.
- On iOS, `fold` needs an Xcode with foldable HID support. The first fold on a host or Xcode builds a helper and takes longer. The response's panel size is not the next snapshot's viewport, so do not use it to place a tap.
- On a foldable iOS simulator, `home` and `app-switcher` press the Home button through the same helper, because the XCUITest Home press does not reach the home screen there. The first press on a host or Xcode builds the helper and takes longer.
- On an unfolded iPhone Duo simulator with the inner panel lit, run `gesture swipe split-view-left` or `gesture swipe split-view-right` to move the full-screen app to that half. Use `open <bundle>` to launch the second app or switch between the two apps. With both apps in Split View, run `gesture swipe split-view-exit` to drag the divider left and make the right-hand app fill the screen. Other devices, a closed Duo, and WebDriver providers refuse these presets with `split_view_unavailable` before any touch. `split-view-exit` also refuses unless the app window reads as a full-height pane docked on the left or right edge of the lit panel and narrower than it. A window that is not such a pane, such as one that fills the panel or a centered sheet, leaves the divider unproven and the drag would pan the app instead.
- `--keyframes` plays a timed hinge trajectory on iOS only, for example `fold --keyframes '[{"atMs":0,"angle":0},{"atMs":1667,"angle":160},{"atMs":5000,"angle":180}]'`.
- For failure reasons, see [error reasons](/docs/error-reasons). For panels and poses, see `agent-device help foldable`.

Simulate an incoming call or SMS:

<!-- generated:command telephony -->

Simulate an incoming call or SMS on an Android emulator over adb.

```bash
agent-device telephony call|accept|cancel <number> | telephony sms <number> <text>
```

Supported targets: [Call and SMS simulation](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help telephony`.

<!-- /generated -->

- Use `telephony` to check how an app reacts to a call or message, for example whether video playback pauses and resumes.
- It works on Android emulators through the local adb executor only. Physical devices and every other platform refuse it with `UNSUPPORTED_OPERATION`.
- The emulator console refuses some events, such as `accept` for a number with no call, with `telephony-console-refused`.
- The emulator drops characters such as emoji from an SMS and delivers the rest.
- The call screen or notification can cover the app. Take a new snapshot before you use refs.

Remote daemons and tenants:

- `--tenant`, `--session-isolation tenant`, `--run-id`, and `--lease-id` enforce lease admission on tenant-scoped daemons.
- `--daemon-base-url http(s)://host:port[/base-path]` calls a remote HTTP daemon instead of a local one. Add `--daemon-auth-token <token>` (or `AGENT_DEVICE_DAEMON_AUTH_TOKEN`) for a non-loopback URL.
- Remote screenshots download to the path you pass. For a remote recording, `record stop ./out/demo.mp4` downloads the video there and any gesture telemetry to `./out/demo.gesture-telemetry.json`. Without a path on `record stop`, the client saves the files in your working directory and warns.
- To drive a Mac's simulators from another machine, see [Remote proxy](#remote-proxy). For hosted devices in CI, see [BrowserStack](/docs/browserstack), [AWS Device Farm](/docs/aws-device-farm), or [TestMu AI](/docs/testmu). For `connect --remote-config`, see [Remote Metro workflow](#remote-metro-workflow).

## Human Takeover

<!-- generated:command takeover -->

Pause agent interactions while a person controls a device.

```bash
agent-device takeover [status | hold | release <hold-id>] [--session <name>]
```

**`takeover hold`**

| Option | What it does |
| --- | --- |
| `--tenant <id>` | Tenant scope identifier for isolated daemon sessions |
| `--run-id <id>` | Run identifier used for tenant lease admission checks |
| `--lease-id <id>` | Lease identifier bound to tenant/run admission scope |
| `--reason <text>` | Human-control hold reason a blocked agent sees (takeover hold) |
| `--ttl-ms <ms>` | Human-control hold TTL in milliseconds, 1000 to 86400000 (takeover hold; default 60000) |
| `--session <name>` | Named session (implicit default is scoped to this workspace + platform) |

**`takeover status`**

| Option | What it does |
| --- | --- |
| `--daemon-transport auto\|socket\|http` | Daemon client transport preference |
| `--tenant <id>` | Tenant scope identifier for isolated daemon sessions |
| `--session-isolation none\|tenant` | Session isolation strategy (tenant prefixes session namespace) |
| `--run-id <id>` | Run identifier used for tenant lease admission checks |
| `--lease-id <id>` | Lease identifier bound to tenant/run admission scope |
| `--session <name>` | Named session (implicit default is scoped to this workspace + platform) |

**`takeover release`**

| Option | What it does |
| --- | --- |
| `--daemon-transport auto\|socket\|http` | Daemon client transport preference |
| `--tenant <id>` | Tenant scope identifier for isolated daemon sessions |
| `--session-isolation none\|tenant` | Session isolation strategy (tenant prefixes session namespace) |
| `--run-id <id>` | Run identifier used for tenant lease admission checks |
| `--lease-id <id>` | Lease identifier bound to tenant/run admission scope |
| `--session <name>` | Named session (implicit default is scoped to this workspace + platform) |

Exact behavior: `agent-device help takeover`.

<!-- /generated -->

Use `takeover` with an active remote connection when a person needs to use its leased device
without racing the agent:

```bash
agent-device takeover --session remote-session
agent-device takeover status --session remote-session
agent-device takeover release <hold-id> --session remote-session
```

`takeover` holds the device until you press Ctrl+C. While it holds, state-changing commands fail with
`DEVICE_IN_USE` and `details.reason: "human_control_active"`; read-only diagnostics still work. It
needs a device-scoped remote lease, so local sessions aren't supported. Holds don't survive a daemon
restart; reconnect and take the hold again. See [Remote proxy](/docs/remote-proxy#human-takeover).

## Web Automation

<!-- generated:command web -->

Manage web automation backend.

```bash
agent-device web setup | web doctor
```

Exact behavior: `agent-device help web`.

<!-- /generated -->

`--platform web` drives a browser through [agent-browser](https://github.com/vercel-labs/agent-browser) and requires Node 24+. Use it when a browser step belongs inside an `agent-device` session, replay, batch, MCP, or Node.js client flow. For standalone browser automation, use `agent-browser` directly.

To use a browser you already run, set `AGENT_BROWSER_CDP` to its debugging port or WebSocket URL before running `agent-device web setup`. Setup skips the Chrome download. Set `AGENT_BROWSER_CDP` in the environment that starts the daemon too.

If a hosted Chromium provider such as [Cloudbrowser](https://cloudbrowser.tv/virtual-browser) supplies a full browser-level WebSocket URL, use it unchanged, including its path and query string. Keep authenticated URLs in the environment, out of command arguments, logs, and shared configuration.

In attach-only mode, `web doctor` checks the backend executable and the presence of the setting. To check the connection, use `open` with a test page reachable from that browser and confirm the expected content in the first snapshot. Use a dedicated test browser because `open` can navigate an existing tab. To add managed Chrome later, unset the variable and run setup again.

Install the web plugin and set up its backend before you open a web session.

```bash
agent-device plugins add @agent-device/web
agent-device web setup
agent-device web doctor
agent-device open "https://example.com" --platform web
# Prints the first interactive snapshot; refs vary.
agent-device get text @e2 --platform web
agent-device is visible 'label="Welcome"' --platform web
agent-device find text "Welcome" exists --platform web
agent-device find label "City" fill "Paris" --platform web
agent-device find text "Continue" click --platform web
agent-device click @e12 --platform web
agent-device hover @e14 --settle --platform web
agent-device fill @e13 "test@example.com" --platform web
agent-device wait text "Welcome" --platform web
agent-device network dump 25 --include headers --platform web
agent-device audio probe start 10 1000 --platform web
agent-device audio probe status --platform web
agent-device audio probe stop --platform web
agent-device screenshot ./artifacts/web-home.png --platform web
agent-device screenshot ./artifacts/web-full.png --platform web --fullscreen
agent-device viewport 1280 900 --platform web
agent-device close --platform web
```

- Run `web setup` before first use and in CI bootstrap. Web commands never install the backend themselves. `web doctor` verifies the install.
- Each web session has its own browser, cookies, and storage. Sessions with different `--session` names run at once. A session name is 1 to 30 letters, digits, `_`, or `-` (1 to 17 under tenant isolation); another name fails with `web_session_name_invalid`. Without `--session`, each workspace gets its own browser.
- Supported: URL open, snapshot refs, `get text/attrs`, `is visible/hidden/exists/absent/focused/text`, `find text/selector`, click/press, hover, fill/type, wait, `network dump`, `audio probe`, screenshot, close, and replay scripts made from those commands.
- Web `find` uses the matched element to bring fields into view for `focus` and `type`. If `click`, `fill`, `focus`, or `type` matches multiple elements, narrow the selector or use `--first` or `--last` in snapshot order.
- Web `click`, `press`, and `hover` press the point resolved for a selector. A browser drops input outside its window: there, a target resolved at the centre of its box is scrolled to and acted on through its element, and any other point, including a selector `fill` target or raw coordinates, is refused with `window-check-failed` and nothing is sent. Scroll it into view and target it again.
- A web `@ref` carries no bounds, so `press @ref`, or `click @ref` with options such as `--count` or `--settle`, needs a selector target.
- A coordinate or selector `fill` clicks the point and replaces the field's text. When the click does not reach an editable text field, such as a date input or a field in a cross-origin frame, it fails with `text_entry_focus_not_observed` and types nothing. Run `snapshot -i` and fill the field by ref instead.
- If the backend requires confirmation, `close` reports a cleanup failure and the browser stays open. Leave the browser session idle so the managed backend can close it after its idle timeout (5 minutes by default). See `agent-device help web`.
- `hover --settle` on web needs a selector or coordinate target, because web refs carry no geometry.
- `audio probe` samples HTML media levels; see [Debugging and profiling](/docs/debugging-profiling#audio-probes).
- Not supported: tab/window/devtools control, network routing/interception/HAR, cookies/storage, downloads/uploads, arbitrary page scripting, multi-page orchestration, and raw browser diagnostics. Use `agent-browser` directly for those.

## Device isolation scopes

```bash
agent-device devices --platform ios --ios-simulator-device-set /tmp/tenant-a/simulators
agent-device devices --platform android --android-device-allowlist emulator-5554,device-1234
```

- `--ios-simulator-device-set <path>` limits simulator discovery and commands to that simulator set. iOS physical devices are not listed while it is set.
- `--android-device-allowlist <serials>` limits Android discovery and selection to those serials.
- Set the same scopes with the `iosSimulatorDeviceSet` and `androidDeviceAllowlist` config keys, or `AGENT_DEVICE_ANDROID_DEVICE_ALLOWLIST`.
- A daemon started with `AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET=<path>` scopes every iOS request to that set and refuses another path with `ios_simulator_device_set_outside_daemon_set`. A daemon that the CLI starts keeps the first value until it restarts.
- Scopes apply before `--device`, `--udid`, and `--serial`, so an out-of-scope selector fails with `DEVICE_NOT_FOUND`.
- If the selected Xcode cannot find a scoped simulator, the Apple runner fails to start with `simulator_set_destination_not_found`.
- On macOS, daemon startup removes a symlink at `~/Library/Developer/XCTestDevices`, including one you made yourself. A symlinked `XCTestDevices` is not supported.

## Device discovery

<!-- generated:command devices -->

List available devices and simulators.

```bash
agent-device devices
```

Exact behavior: `agent-device help devices`.

<!-- /generated -->

<!-- generated:command capabilities -->

List supported commands for the selected device.

```bash
agent-device capabilities
```

Exact behavior: `agent-device help capabilities`.

<!-- /generated -->

```bash
agent-device devices --platform ios
agent-device devices --platform vega --target tv
agent-device capabilities --platform android
agent-device capabilities --session checkout --json
```

- `devices` lists available targets after `--platform` and [isolation scopes](#device-isolation-scopes). Each device shows `model` and `osVersion` when the platform reports them. These fields describe a device and are not selectors.
- For Android emulators, the daemon policy's `devices.allow` matches the ADB serial (for example, `emulator-5554`) while running and the Android Virtual Device (AVD) name (for example, `Pixel_7`) while stopped. If the policy lists only the AVD name, the running emulator is omitted.
- `open --json` and `session list --json` report the attached device the same way, so a CI job can record the OS a run used. A cloud provider can grant a different OS than you asked for.
- `capabilities --json` lists the commands the target supports in `availableCommands`. Use it instead of keeping your own platform support table. On Android, `targetReadiness.press: "bounded-geometry"` means ref and selector presses already wait for moving targets, so a test harness needs no fixed delay before a tap.

### HarmonyOS command boundary

HarmonyOS runs through the optional `@agent-device/harmonyos` plugin (`agent-device plugins add @agent-device/harmonyos`; see [Installation](/docs/installation#harmonyos-prerequisites)). HarmonyOS support uses HDC and ArkUI `uitest`. On API 24 devices it supports lifecycle and HAP deployment, ArkUI snapshot/screenshot and selector reads, one-pointer touch and text actions, keyboard `enter`/`dismiss`, app logs, foreground app state, process RSS samples, and `settings clear-app-state`. Run `agent-device capabilities --platform harmonyos` for the command list of a selected device. A screenshot path ending in `.png` (case-insensitive) captures a PNG through `uitest screenCap`. All other paths capture JPEG.

- In structured snapshots, a plain ArkUI `Button` or `Text` leaf uses its visible caption as `label` when it has no accessibility description. The resource ID stays in `identifier`. Editable and secure values are excluded from this fallback. When a nearby control borrows a caption, only the control gets that fallback label.
- Gestures use one pointer. Multi-touch gestures and `gesture drag` return `UNSUPPORTED_OPERATION`.
- `open --launch-args` appends each argument unchanged to the `aa start` command, such as `--launch-args --ps --launch-args configKey --launch-args debug` for a string extra. Each argument must be a plain word of letters, digits, and `_@%+=:,./-`; other arguments return `INVALID_ARGS` before any app operation, such as a relaunch force-stop. Device selection can still query HDC.
- Physical devices support whole-screen recording with `record start <path> --scope device` or `--scope system`, without `--fps`, `--quality`, or `--hide-touches`. Emulator recording is refused.
- Not available: orientation, clipboard, alerts, network/audio capture, push and app-event delivery, React Native helpers, and trace capture. `settings` supports only `clear-app-state`. `perf memory sample` reports process RSS only.

### Linux command boundary

Linux desktops run through the optional `@agent-device/linux` plugin (`agent-device plugins add @agent-device/linux`; see [Installation](/docs/installation#linux-prerequisites)). The Linux device is the machine the daemon runs on, so discovery answers one desktop on a Linux host. Input goes through `xdotool` on X11 and `ydotool` on Wayland; snapshots read the AT-SPI2 tree through a Python helper the plugin ships. Run `agent-device capabilities --platform linux` for the command list of a selected device.

- Without the plugin, a command such as `devices` or `open` that names `--platform linux` answers `UNSUPPORTED_PLATFORM` with `error.details.reason: plugin-not-installed`, the package name, and the install command. Commands that name no platform, such as `devices` and a `doctor` call with no `--platform` and no session, skip Linux. A `doctor` call bound to a session takes the toolchain platform from that session's device. `doctor` does not fail: when its toolchain platform is Linux, it reports a failing toolchain row with `evidence.reason: plugin-not-installed`, the plugin name, and its install command.
- `open <name>` starts an executable from the daemon host's `PATH` detached, so the app outlives the command that opened it. A name that is a path or URL, or one that is not an executable, goes to `xdg-open`. `close` closes the app's window through `wmctrl` when the session has it, and otherwise ends the process by name.
- A missing desktop tool answers `TOOL_MISSING` and names the tool its display server needs: X11 uses `xdotool`, `xclip` or `xsel`, and `scrot`, `import`, or `gnome-screenshot`; Wayland uses `ydotool`, `wl-paste`, `wl-copy`, and `grim` or `gnome-screenshot`.
- `react-native dismiss-overlay` runs, because it runs wherever tapping runs, and answers `detected: false`: a Linux desktop hosts no React Native development overlay. See [React Native overlays](#react-native-overlays).
- Not available: screen recording, alerts, orientation, hover, multi-touch gestures, target-authored `gesture drag`, app logs, performance sampling, network and audio capture, and trace capture.

## Diagnostics

<!-- generated:command doctor -->

Diagnose device, app, dev-server, and RN/Expo readiness.

```bash
agent-device doctor [--platform ios|android|harmonyos|vega|macos|linux|web|apple] [--app <id-or-name>] [--remote]
```

| Option | What it does |
| --- | --- |
| `--app <id-or-name>` | Target an app without opening it: doctor verifies an installed app by id or name; settings applies an app-scoped change (permission, iOS location) to a bundle id or package; pull requires it (or an active session app) for iOS App Group lookup and membership verification |
| `--remote` | Doctor: check remote connection setup instead of local device inventory |

Exact behavior: `agent-device help doctor`.

<!-- /generated -->

```bash
agent-device doctor
agent-device doctor --platform ios
agent-device doctor --platform android --app com.example.myapp
agent-device doctor --remote --json
```

- `doctor` is read-only: it never boots, installs, or changes the device. Without `--platform`, it checks every discoverable target.
- A host tool can be slow on its first call, for example while the iOS simulator service starts. `doctor` has one deadline for its whole result. When a platform's device inventory has not answered by then, `doctor` stops that read and answers with the checks it has. The check `device-<platform>` then has `evidence.reason: doctor_inventory_deadline_exceeded`. Run `doctor` again after the tool has started.
- `--app` checks whether the app is installed and enables app-specific diagnostics. To check Metro reachability, run `doctor` locally on the Metro host from your project directory.
- `--remote` runs only the checks that don't need a booted device; use it in CI bootstrap.

## Prepare Apple runner

<!-- generated:command prepare -->

Pre-warm platform helpers before automation.

```bash
agent-device prepare ios-runner (--platform ios|macos | --build-only [--platform ios]) [--timeout <ms>]
```

| Option | What it does |
| --- | --- |
| `--build-only` | Prepare ios-runner: build or reuse the iOS simulator runner cache and stop, without a device. Waits for the build. Use without a session or a named device. The optional scope flags are --platform ios and --target mobile |

Also accepts: [common options](#common-options): `--timeout <ms>`.

Supported targets: [Prepare the Apple runner](/docs/capabilities#apps-and-devices).

Exact behavior: `agent-device help prepare`.

<!-- /generated -->

```bash
agent-device prepare ios-runner --platform ios --timeout 240000
```

- In Apple CI setup, run `prepare ios-runner` after the device boots and the app is installed, before the first `snapshot`, `replay`, or `test`. It builds or reuses the Apple runner, starts it, and checks that it answers.
- In JSON output, the phase timings can overlap. Use `timing.additiveParts` for totals that add up.
- CI may cache `~/.agent-device/apple-runner/derived` when the cache key includes the exact agent-device package contents and Xcode version. agent-device rebuilds a cached runner whose files changed, and trims old cache entries; see `AGENT_DEVICE_IOS_RUNNER_CACHE_KEEP` in [Configuration](/docs/configuration#supported-environment-variables).
- `runner_cache_uncertifiable` means the build products could not be verified. Point `AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH` at a plain directory you own, or follow the error hint.
- `~/.agent-device/ios-runner` belongs to older versions. Delete it once no older version runs.
- On Apple silicon with Xcode 27.x, a stable release can download a matching iOS Simulator runner on the first launch without a local runner cache. If the download is unavailable or the exact Xcode and SDK builds differ, the CLI builds locally.
- Runner build and start output goes to the session's `runner.log`. `daemon.log` covers daemon startup.

## TV targets

<!-- generated:command tv-remote -->

Press a TV remote navigation, media, or hardware button.

```bash
agent-device tv-remote [press|longpress] <up|down|left|right|select|menu|home|back|volume-up|volume-down|mute|power|sleep|wake|media-play-pause|media-play|media-pause|media-stop|media-next|media-previous|media-rewind|media-fast-forward|channel-up|channel-down|last-channel|guide|info|captions|tv-input|color-red|color-green|color-yellow|color-blue|android-keycode:<n>> [--duration-ms <ms>]
```

| Option | What it does |
| --- | --- |
| `--duration-ms <ms>` | Scroll: pace the gesture over this duration when supported; tv-remote: hold the button this long (Android TV long-presses on any positive value) |

Supported targets: [TV remote keys](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help tv-remote`.

<!-- /generated -->

```bash
agent-device open YouTube --platform android --target tv
# Prints the first interactive snapshot; refs vary.
agent-device apps --platform android --target tv
agent-device tv-remote press down --platform android --target tv
agent-device tv-remote press select --platform android --target tv
agent-device tv-remote longpress select --platform android --target tv
agent-device tv-remote android-keycode:300 --platform android --target tv
agent-device screenshot tv-focus.png --overlay-refs --platform android --target tv
agent-device open Settings --platform ios --target tv
agent-device screenshot apple-tv.png --platform ios --target tv
agent-device plugins add @agent-device/vega
agent-device plugins add @agent-device/vega
vega virtual-device start
agent-device devices --platform vega --target tv
agent-device open com.example.app.main --platform vega --target tv --session vega-tv
agent-device tv-remote press down --platform vega --target tv --session vega-tv
agent-device tv-remote press select --duration-ms 900 --platform vega --target tv --session vega-tv
agent-device close com.example.app.main --session vega-tv
vega virtual-device stop
```

- TV targets include Apple TV and Android TV simulators, emulators, and devices, plus Fire TV devices running Fire OS. Vega OS support covers the Vega Virtual Device (VVD) and Vega OS TV hardware in developer mode.
- TV targets are focus-first: move focus with `tv-remote` before you select a control. Do not use raw `adb shell input keyevent` in command plans.
- `tv-remote` is TV-only. Phones, tablets, and WebDriver (Appium) sessions refuse it.
- All TV backends support `up`, `down`, `left`, `right`, `select`, `menu`, `home`, and `back`. Vega OS also supports `channel-up` and `channel-down`. The other named buttons are Android TV only. For an Android TV button without a name, use `android-keycode:<n>`.
- A response confirms that the button was sent. It does not verify playback, volume, or display state, and `power` and `sleep` can turn the screen off.
- On Android TV, `longpress` has no exact hold time. On tvOS and Vega, `--duration-ms` is an exact hold.
- Fire TV with Fire OS connects as an Android TV device over ADB: enable ADB debugging in Settings > My Fire TV > Developer options, run `adb connect <device-ip>:5555`, and use `--platform android --target tv`. Android TV snapshots need Android 6.0 or newer.
- tvOS supports the same runner commands as iOS. `back` is the Menu button and `home` is Home. Simulator-only helpers such as `settings` and `push` stay simulator-only, and multi-touch gestures are refused. On a tvOS Simulator, a blocking system prompt such as the App Tracking Transparency alert shows in `snapshot` as an `Alert` with its title and buttons, and the button `select` would activate carries `focused`; `alert get` returns its title in `message` and its buttons in `items`. If PineBoard initially focuses the localized hint (`Select:` in English or `Sélectionner :` in French), neither answer is focused. Use `tv-remote press down` and check `snapshot` for the focused button before answering.
- Vega OS: install the optional `@agent-device/vega` plugin first. Use `--platform vega --target tv` with component IDs such as `com.example.app.main`. Both the VVD and Vega OS TV hardware in developer mode are supported, for example a Fire TV running Vega OS connected with `vda connect 192.168.0.10:5555`.
  - Supported: open, close, `back`, `home`, the eight navigation buttons, `channel-up`, `channel-down`, `snapshot`, `tap`, `fill`, `type`, and `keyboard dismiss`. Screenshot, swipe/scroll, long press, and focus-by-point are unsupported.
  - `snapshot` reads the UI tree from the on-device Vega Automation Toolkit, and `tap` and `fill` act on the element at the point through the toolkit because TV hardware has no touch screen; where no actionable element covers the point, `tap` sends `inputd-cli touch` instead. `keyboard dismiss` presses Back only while the system keyboard dialog is open.
  - On hardware, the Automation Toolkit service starts only after `/tmp/automation-toolkit.enable` exists on the device: run `vda -s 192.168.0.10:5555 shell touch /tmp/automation-toolkit.enable`, and run it again after a reboot.
  - Device commands are written to one persistent `vda shell` session per device, and Automation Toolkit calls go to a port that `vda forward` maps to the device, so `vda` from the Vega SDK is required. When `vega which vda` finds no `vda`, or `vda devices` does not list the device, `open`, `close`, `tv-remote`, `back` and `home` run through the Vega CLI (`launch-app`, `terminate-app`, `run-cmd`) instead, and every other device command is refused before anything is sent, with `dispatched: "no"` and a typed reason: `vega-vda-not-found`, `vega-vda-device-not-listed`, `vega-vda-no-matching-hostname`, or `vega-vda-hostname-unreadable`.
  - On Vega OS 2.0, the app determines whether the on-screen keyboard opens, including on the VVD. If you expect a keyboard and none appears, check the [keyboard services in your app manifest](https://developer.amazon.com/docs/vega/2.0/keyboard-issues).
  - If no keyboard opens, `fill` sends delete presses and text directly to the focused field. These deletes do not trigger React Native's `onChangeText`, so after `fill ""` a controlled field can show its old value on the next render.
- LG webOS and Samsung Tizen TVs run through optional plugins. See [LG webOS](/docs/webos) and [Samsung Tizen](/docs/tizen).
- On Android TV and tvOS, use `screenshot --overlay-refs` to see which control has focus when focus metadata is missing.

## watchOS simulators

Apple Watch simulators use the same XCUITest runner as iOS. Select one with `--platform ios` and its `--udid` or `--device` name; a watch is never picked when another Apple simulator matches.

```bash
agent-device open com.apple.NanoSettings --platform ios --device "Apple Watch Series 11 (46mm)" --session watch
# Prints the first interactive snapshot; refs vary.
agent-device press 'label="Smart Stack"' --session watch --settle
agent-device scroll down --session watch
agent-device swipe 180 124 20 124 --session watch
agent-device back --session watch
agent-device close --session watch --shutdown
```


- Simulators only. The host needs the watchOS simulator runtime: `xcodebuild -downloadPlatform watchOS`.
- `scroll up|down` turns the Digital Crown, which also moves pickers and steppers that have crown focus. `scroll left|right` is refused; swipe instead.
- `gesture swipe right-edge` goes back. `back` works only while a navigation back button is shown; on a root screen it refuses with `back_swipe_not_dispatched`, so press the screen's close control by ref.
- `home` presses the Digital Crown and acts on whatever is on screen: from an app it shows the watch face, and from the watch face it opens the app grid. Other commands act on the session app and bring it to the foreground first, so they cannot reach the watch face overlays such as Notification Center and the Smart Stack.
- `fill` and `type` type into the system input sheet and press its Done button by its English label. On another system language, the command fails with `TEXT_INPUT_COMMIT_NOT_OBSERVED` and the text stays in the sheet; press its commit button by ref.
- `action-button` works on Apple Watch Ultra only.
- `record` captures the watch screen as on an iOS simulator.
- `open`, `close`, `install`, `uninstall`, `boot`, `snapshot`, `find`, `wait`, `is`, `get`, `press`, `longpress`, `appstate`, and `screenshot` work as on iOS.
- Every other command is refused with `unsupported-platform-leaf`, including `orientation`, `keyboard`, `app-switcher`, `clipboard`, `settings`, `alert`, `logs`, `network`, `perf`, `push`, `apps`, and multi-touch gestures.
- Open apps by their watch bundle ID, such as `com.apple.NanoSettings`. Aliases such as `settings` resolve to iPhone bundle IDs.

## Desktop targets

```bash
agent-device devices --platform macos
agent-device open TextEdit --platform macos
agent-device open --platform macos --surface desktop
```

- `--platform macos`, or `--platform apple --target desktop`, selects the host Mac as a `desktop` target. Run `agent-device help macos` for the exact contract.
- Use an `app` session for normal app control: `open`, `snapshot`, `click`, `fill`, `press`, `scroll`, `back`, `screenshot`, `record`. In an app session, `screenshot` captures the app window, not the whole desktop.
- Use the other surfaces to inspect desktop-wide UI before you choose an app: `frontmost-app` is the focused app, `desktop` is the visible windows, and `menubar` is the active app's menu bar and menu extras. `desktop` is inspect-only. To act inside one app, open it in an `app` session.
- `open <app> --platform macos --surface menubar` targets one app's menu bar extras. Prefer it for status-item apps.
- `open <app>` attaches to a copy of the app that is already running, including one you started yourself. A copy still registering with macOS, or copies running from more than one path, can get a second instance.
- When several builds of an app share one bundle id, start the one you want yourself, then attach by bundle id: `open "$PWD/build/MyApp.app"`, then `agent-device open com.example.myapp --platform macos`. While that is the only running copy, the session drives it, even when macOS prefers another build for the id. `close` quits it.
- Prefer selectors and `@ref`s over x/y, because window positions shift between runs. Use `click --button secondary` for context menus, then run `snapshot -i` again.
- On `frontmost-app` and `menubar`, Finder and similar apps read two quick `--count` clicks as a double-click. Pass an `--interval-ms` longer than the system double-click time to keep them apart.
- macOS desktop automation runs through the optional `@agent-device/macos` plugin (`agent-device plugins add @agent-device/macos`; see [Installation](/docs/installation#macos-desktop-notes)). Without the plugin, a command such as `devices` or `open` that names `--platform macos` answers `UNSUPPORTED_PLATFORM` with `error.details.reason: plugin-not-installed`, the package name, and the install command. A `devices` call that names no platform leaves the Mac out. iOS and tvOS targets do not need the plugin.
- macOS also supports `clipboard`, `trigger-app-event`, `logs`, `network dump`, `audio probe` (needs Screen Recording permission), `alert`, and part of `settings` (see [Settings helpers](#settings-helpers)).
- Mobile-only commands are unsupported on macOS: `boot`, `shutdown`, `home`, `orientation`, `app-switcher`, `action-button`, `shake`, `media`, `fold`, `install`, `reinstall`, `uninstall`, `install-from-source`, and `push`.

Set `AGENT_DEVICE_MACOS_APP_BACKEND=native` to run macOS app sessions without XCTest. The app can stay behind other windows, and your pointer stays yours. With the native backend:

- Each app on the `app` surface is a device of its own, so several agents can drive different apps on one Mac. Two sessions on the same app conflict. A `desktop`, `menubar`, or `frontmost-app` session holds the whole Mac.
- An app session opens and closes only its own app. Use a new `--session` for another app or surface.
- An app session refuses `clipboard`, `settings`, and `audio probe` with `unsupported-device-scope`, because they act on the whole Mac. Use a `--surface desktop` session for them.
- An app session cannot see UI that another process shows, such as a system permission prompt.
- Electron and other Chromium-based apps show their web content in the snapshot. The first `snapshot` turns on the app's Chromium accessibility tree, which stays on while the app runs.
- `click`, `press`, and `fill` need an element with an accessibility action inside one of the app's windows, not its menu bar. `scroll` scrolls the area at the center of the front window.
- `screenshot` captures only the app's front window, even when it is covered.
- `click --button secondary` fails with `context-menu-not-observed` when no menu opened. Take a snapshot and retry on another element.
- `record`, `prepare`, `back`, `longpress`, `--hold-ms`, `--double-tap`, and gestures fail with `unsupported-device-backend`. Use the default XCTest backend for those.
- Copies of one app need distinct bundle ids. Use one agent-device version per claims directory.

The daemon reads `AGENT_DEVICE_MACOS_APP_BACKEND` when it starts. When your shell sets it to another backend than the running local daemon uses, a command that reaches the Mac fails with `macos-app-backend-mismatch` before it acts on the Mac (`details.dispatched: no`). Stop that daemon with `agent-device daemon stop --state-dir <path>`, then rerun; close a daemon that a host process embeds with the handle from `startAgentDevice()` instead. A shell that leaves the variable unset or blank uses the daemon's backend. Other platforms and remote daemons are not compared.

```bash
# One app, full interaction
agent-device open TextEdit --platform macos
# Prints the first interactive snapshot; refs vary.
agent-device fill @e3 "hello"
agent-device screenshot textedit.png
agent-device close

# Desktop-global inspection first
agent-device open --platform macos --surface desktop
agent-device is visible 'role="window" label="Notes"'
agent-device screenshot desktop.png
agent-device close

# Menubar / menu-extra inspection
agent-device open --platform macos --surface menubar
agent-device wait 'label~="Wi-Fi|Control Center|Battery"'
agent-device close

# Targeted menu bar app inspection
agent-device open MenuBarApp --platform macos --surface menubar
agent-device close
```

## Snapshot and inspect

<!-- generated:command snapshot -->

Capture or diff the accessibility tree.

```bash
agent-device snapshot [--diff] [-i] [--depth, -d <depth>] [--scope, -s <scope>] [--raw] [--actions] [--observe-only] [--force-full] [--timeout <ms>]
```

| Option | What it does |
| --- | --- |
| `--diff` | Snapshot: show structural diff against the previous session baseline |
| `--record` | Force-record this action into a repair-armed heal; per-invocation only, the retired config key "record" no longer opts in (mutually exclusive with --no-record) |
| `-i` | Snapshot: interactive elements only |
| `--actions` | Snapshot: name the affordances merged inside an element (iOS sim or physical iPhone/iPad); not directly invokable — reach them via the detail screen, labeled children, or coordinates |
| `--observe-only` | Snapshot: Android geometry without refs or session; iOS refs without foreground repair |
| `--force-full` | Snapshot: re-emit the full tree even when unchanged |

Also accepts: [common options](#common-options): `--timeout <ms>`, `--depth, -d <depth>`, `--scope, -s <scope>`, `--raw`.

Supported targets: [Accessibility snapshot, snapshot diff, and audit](/docs/capabilities#inspect-and-verify-the-ui).

Exact behavior: `agent-device help snapshot`.

<!-- /generated -->

<!-- generated:command get -->

Read element text or attributes.

```bash
agent-device get text|attrs <@ref|selector>
```

| Option | What it does |
| --- | --- |
| `--record` | Force-record this action into a repair-armed heal; per-invocation only, the retired config key "record" no longer opts in (mutually exclusive with --no-record) |

Also accepts: [common options](#common-options): `--depth, -d <depth>`, `--scope, -s <scope>`, `--raw`.

Supported targets: [Refs, selectors, element lookup, and attribute reads](/docs/capabilities#inspect-and-verify-the-ui).

Exact behavior: `agent-device help get`.

<!-- /generated -->

```bash
agent-device snapshot -i
agent-device snapshot -i -s "Settings"
agent-device diff snapshot -i
agent-device get text @e1
agent-device get attrs @e1
```

- `get text <selector>` answers when every match shows the same text. If the texts differ, or one is empty or cut off, it fails with `AMBIGUOUS_MATCH` and lists up to five candidates. Narrow the selector or read one by its ref.


- `--observe-only` on Android ADB returns geometry without action refs or `refsGeneration`, preserves the session baseline and existing refs, and publishes no session. On local iOS/iPadOS, it issues refs for the existing session while refusing activation or foreground repair. See [Observe-only snapshots](/docs/snapshots#android-observe-only-snapshots).
- `--raw` returns the full provider tree, including offscreen nodes and structural wrappers. See [iOS capture behavior](/docs/snapshots#ios-capture-behavior) and [Android capture behavior](/docs/snapshots#android-capture-behavior).
- A source checkout must run `pnpm build:android` before Android verification, because Android snapshots install a bundled helper.
- `truncated: true` means the capture hit a backend node limit and the last elements are missing; see [Truncated captures](/docs/snapshots#truncated-captures).
- For `viewport`, `--scope`, and `--actions`, see [Snapshots](/docs/snapshots).
- `diff snapshot` (also `snapshot --diff`) compares with the previous snapshot in the session, then makes the new one the baseline. Both forms reject extra positional arguments, such as a filename, and leave the baseline unchanged on that error. A snapshot read with different flags starts a new baseline instead of listing changes.

### Audit the current screen

<!-- generated:command audit -->

Report advisory accessibility findings.

```bash
agent-device audit
```

Supported targets: [Accessibility snapshot, snapshot diff, and audit](/docs/capabilities#inspect-and-verify-the-ui).

Exact behavior: `agent-device help audit`.

<!-- /generated -->

`audit` checks the current screen for accessibility problems. Findings are review prompts, not failures, and `audit` changes nothing on the device.

- It checks for small targets, controls with no accessible name, controls of one role that share a name, and controls covered by other UI. `agent-device help audit` describes each check and its exemptions.
- On Android, `audit` also prints an estimated TalkBack swipe order for each app window, as refs. The estimate uses TalkBack's ordering rules on the captured tree, so it can differ from TalkBack where TalkBack scrolls, moves between windows, or reads web content. Confirm an order problem with TalkBack on a device.
- On iOS 17+ with the XCTest runner, `audit` also runs Apple's native accessibility checks. Other targets run the heuristic checks only. Apple's Dynamic Type and clipped-text checks are not run; `agent-device help accessibility` describes the large text check to use instead.
- A system alert over the app stops Apple's checks with `native_audit_blocked_by_alert`. Run `agent-device alert accept` or `agent-device alert dismiss`, then run `audit` again. A runner answer the CLI cannot read fails with `native-audit-invalid-result`.
- When a native finding matches a captured element, it includes its ref. Otherwise, match its `rect` against a new snapshot before you act. A finding without a rect names no element, so report it without acting.
- Like `find`, `audit` returns pinned refs such as `@eN-s<refsGeneration>`; press those. Take a new snapshot before you use other refs.

## Wait and alerts

<!-- generated:command wait -->

Wait for a duration, text, selector, strict absence, or stable UI.

```bash
agent-device wait <ms>|text <text>|@ref|<selector>|absent text <text> [timeoutMs]|absent <selector> [timeoutMs]|stable [quietMs] [timeoutMs] [--timeout <ms>]
```

Also accepts: [common options](#common-options): `--timeout <ms>`, `--depth, -d <depth>`, `--scope, -s <scope>`, `--raw`.

Supported targets: [Wait for text, selectors, and timeouts](/docs/capabilities#inspect-and-verify-the-ui).

Exact behavior: `agent-device help wait`.

<!-- /generated -->

<!-- generated:command alert -->

Inspect, accept, or dismiss a platform alert.

```bash
agent-device alert [get|accept|dismiss|wait] [timeout] [--label <text>]
```

| Option | What it does |
| --- | --- |
| `--label <text>` | Alert accept/dismiss: activate the one enabled button whose label is exactly this text (iOS XCTest runner) |

Supported targets: [Read, accept, and dismiss system alerts](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help alert`.

<!-- /generated -->

For `wait`, the maximum fixed duration or explicit timeout is 2,147,453,647 ms. Longer waits return `INVALID_ARGS`.

```bash
agent-device wait 1500
agent-device wait stable 500 2000  # Quiet window and timeout are nonnegative milliseconds
agent-device wait text "Welcome back" 20000  # Wait up to 20 seconds for this substring
agent-device wait text 0042        # Wait for the text "0042" using the default timeout
agent-device wait @e12
agent-device wait 'role="button" label="Continue"' 5000
agent-device wait absent 'label="Loading..."' 5000
agent-device wait absent 'text="Refreshing content"'  # Wait for this exact text to disappear
agent-device alert
agent-device alert get
agent-device alert wait 3000
agent-device alert accept
agent-device alert dismiss
agent-device alert accept --label "Beim Verwenden der App erlauben"
```

- Prefer `wait text` or a selector wait over a fixed `wait <ms>`. A fixed wait takes one nonnegative duration in milliseconds. Selector waits resolve selectors the same way as `click` and `is`.
- `wait absent <selector>` requires zero matches in a complete, readable capture. Off-screen matches keep it pending. It refuses `--scope` and `--depth`. See [Web ID checks](#assertions).
- `wait text <value>` never matches an editable field by its current value. So `wait text` after `fill` waits until the app shows that text elsewhere, for example after Save. To check the field itself, use `is text <selector> <value>` or `get text`.
- `wait @ref` waits for the ref's label text, so a duplicate label can match another element. You can add one nonnegative timeout in milliseconds, as in `wait @e12 2000`. To wait for one field, use a selector such as `wait 'id="email"'`.
- Wait failures carry `error.details.reason`; see [error reasons](/docs/error-reasons#wait). Retry `wait_capture_stalled` and `wait_runner_restart_exhausted`. Retry `wait_readiness_exhausted` with a timeout that covers the iOS runner start. `wait_target_absent`, `wait_target_present`, `wait_stable_timeout`, and `wait_deadline_exceeded` mean the screen did not reach the expected state in time. `wait_landmark_identity_mismatch` comes from a replay guard. `predicate_failed` means strict `wait absent` could not prove absence because no valid capture arrived.
- Branch on `readableCaptures`, `waitedMs`, `matches`, and `firstMatch` instead of parsing error text. A timed-out wait also lists its `polls` and a `logPath` to the full request log.

Handle system alerts:

- `alert` handles system alerts on iOS, macOS, and Android permission dialogs. On iOS it also covers app-owned modal popups and Safari's page prompts.
- On Android, `alert` also handles the "isn't responding" (ANR) dialog in any device language: `dismiss` presses Close app, and `accept` presses Wait. While an ANR dialog has focus and its process does not belong to the session app alone, commands that act on the screen are refused and their hint names `alert`. An ANR of the session app is closed, and the app is relaunched, before the command runs.
- Use `alert get` for a quick check, and `alert wait <short-ms>` only when a prompt may appear after async work. Do not use `settings permission` to answer a dialog already on screen; it is for setup before a flow.
- `accept` and `dismiss` are sent once and never replayed, even if the response is lost. A closed alert does not prove that a permission was granted, so verify the app outcome.
- `accept` picks the lasting grant, such as `Allow While Using App` over `Allow Once`, or "Allow all" on Android's partial-media sheet. On iOS, `dismiss` presses only a recognized decline button, such as `Cancel` or `Don't Allow`. iOS recognizes English labels only, on simulators and physical devices alike. When `open` answers the `Open in "<App>"?` prompt, it still does so in a simulator's preferred languages: it presses the prompt's own open button, and taps nothing if another alert has replaced the prompt.
- On iOS, when no button fits, `accept` and `dismiss` press nothing and fail with `ALERT_BUTTON_NOT_FOUND` (`details.reason: alert_button_not_found`). Two buttons of equal rank fail with `ALERT_BUTTON_AMBIGUOUS` (`details.reason: alert_button_ambiguous`). Both errors list the alert in `details.alertTitle` and `details.alertButtons`. For a system alert, pick the button you want and run `alert accept --label "<button>"`, or `alert dismiss --label "<button>"`. This is how you answer a prompt in another language. For an app's own alert or popup, run `snapshot -i` and `press @ref`.
- iOS can show a confirmation dialog as a popover without its Cancel button. When none of its buttons has a recognized decline label, `alert dismiss` fails with `ALERT_BUTTON_NOT_FOUND`. To close a popup without choosing a button, take a `screenshot` and press an empty point outside the popup. When the app lets touches through a popover (`passthroughViews`), that press may not close it.
- `--label` presses the one enabled button of the system alert on screen when the command runs whose label is exactly that text, whatever its rank. It never presses an app's own alert or the app underneath. It refuses with the same reasons, and presses nothing, when no enabled button or several carry the label, or when the alert changes before the tap. It succeeds only when that alert is gone. Android and macOS refuse `--label` with `alert-label-unsupported`.
- On Android, an unrecognized or ambiguous button fails with `alert_button_undecided`, and nothing is pressed. Read the labels with `alert get`, then press your choice with `snapshot -i` and `press @ref`. macOS falls back to the default or cancel button, then the first or last button.
- On Android, `accept` and `dismiss` press a button only after two reads 600 ms apart report it with the same label at the same position. A prompt that is still sliding in is not pressed where it was. If no two such reads agree within the alert window, they fail with `alert-button-moving`, and nothing is pressed.
- With `alert`, `ALERT_UNRESOLVED` means the runner could not finish reading the prompt or found one without actionable controls. Inspect it with `screenshot` and `snapshot -i`, then `press @ref` if the visible button has a ref. On iOS, the same error can stop a coordinate press before it taps when the check for a blocking system prompt is inconclusive. Inspect the screen with `screenshot` before retrying.
- On the iOS runner, `ALERT_NOT_ACTIVATED` means no button was activated (`details.dispatched: no`). `alert-window-expired`, `ALERT_CONFIRMATION_UNAVAILABLE`, `ALERT_DEADLINE_EXCEEDED`, and `dispatched: unknown` mean the press may have happened. Run `alert get` before you act again.
- An `alert get` that fails with `runner_main_thread_timeout` does not mean there is no alert. Run `alert get` again.
- A screen with no alert answers `alert get --json` with `status`: `none`, on every platform that serves `alert`. Branch on `status`, not on the message.
- If a sheet or permission prompt is visible but `alert` reports none, run `snapshot -i -s "<visible label>"`, then `press @ref` on the visible button.

## Interactions

On Android, `press --double-tap` and `click --double-tap` send both taps in one device-side gesture through the snapshot helper.

<!-- generated:command click -->

Click or tap a UI target.

```bash
agent-device click <x y|@ref|@ref,...|selector>
```

| Option | What it does |
| --- | --- |
| `--count <n>` | Repeat count for press, swipe and gesture tap series |
| `--interval-ms <ms>` | Delay between press iterations |
| `--hold-ms <ms>` | Press or gesture tap hold duration for each iteration; for gesture pan, the hold before the move |
| `--jitter-px <n>` | Deterministic per-axis coordinate jitter in pixels |
| `--double-tap` | Use double-tap gesture per press iteration |
| `--verify` | Capture cheap post-action evidence (AX digest, node counts, changedFromBefore) instead of a follow-up snapshot |
| `--button primary\|secondary\|middle` | Click: choose mouse button (middle reserved for future macOS support) |

Also accepts: [common options](#common-options): `--settle`, `--settle-quiet <ms>`, `--timeout <ms>`, `--depth, -d <depth>`, `--scope, -s <scope>`, `--raw`.

Supported targets: [Tap, press, and fill](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help click`.

<!-- /generated -->

<!-- generated:command press -->

Short-press a UI target.

```bash
agent-device press <x y|@ref|@ref,...|selector>
```

Aliases: `tap`.

| Option | What it does |
| --- | --- |
| `--count <n>` | Repeat count for press, swipe and gesture tap series |
| `--interval-ms <ms>` | Delay between press iterations |
| `--hold-ms <ms>` | Press or gesture tap hold duration for each iteration; for gesture pan, the hold before the move |
| `--jitter-px <n>` | Deterministic per-axis coordinate jitter in pixels |
| `--double-tap` | Use double-tap gesture per press iteration |
| `--verify` | Capture cheap post-action evidence (AX digest, node counts, changedFromBefore) instead of a follow-up snapshot |

Also accepts: [common options](#common-options): `--settle`, `--settle-quiet <ms>`, `--timeout <ms>`, `--depth, -d <depth>`, `--scope, -s <scope>`, `--raw`.

Supported targets: [Tap, press, and fill](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help press`.

<!-- /generated -->

<!-- generated:command focus -->

Focus input at screen coordinates.

```bash
agent-device focus <x> <y>
```

Supported targets: [Focus an element](/docs/capabilities#inspect-and-verify-the-ui).

Exact behavior: `agent-device help focus`.

<!-- /generated -->

```bash
agent-device click @e1
agent-device click @e1 --button secondary   # macOS secondary click / context menu
agent-device click @e13,@e14                # one plan, one admission pass
agent-device press @e13,@e14                # a two-key plan; up to 16 refs
agent-device focus @e2
agent-device fill @e2 "text"          # Replace the field value
agent-device fill @e2 "search" --delay-ms 100
printf %s "$PASSWORD" | agent-device fill @e2 --text-stdin   # Text from stdin, kept out of argv
agent-device type "text"              # Type into focused field without clearing
agent-device type "query" --delay-ms 100
agent-device press 300 500
agent-device press 300 500 --count 12 --interval-ms 45
agent-device press 300 500 --count 6 --hold-ms 120 --interval-ms 30 --jitter-px 2
agent-device swipe 540 1500 540 500
agent-device swipe 540 1500 540 500 --count 8 --pause-ms 30 --pattern ping-pong
agent-device gesture pan 200 420 0 -80 500
agent-device gesture pan 200 420 80 -40 700 --pointer-count 2
agent-device gesture fling right 200 420 180
agent-device gesture drag 'id="drag-source"' 'id="drop-target"'
agent-device gesture drag @e4-s12 'label="Archive"' 700 600 200
agent-device longpress 300 500 800
agent-device hover @e12 --settle       # Web only: move the pointer without pressing
agent-device scroll down 0.5
agent-device scroll down --pixels 320
agent-device scroll down --until 'label="Sign in"'
agent-device scroll refresh           # pull-to-refresh at the top of the list
agent-device gesture pinch 2.0          # zoom in 2x
agent-device gesture pinch 0.5 200 400 # zoom out at coordinates
agent-device gesture pinch 2 @e17       # zoom in 2x centered on an element
agent-device gesture rotate 35 200 420 # rotate app content
agent-device gesture transform 200 420 80 -40 2 35 700 # combined pan, zoom, and rotate
agent-device gesture tap 80 300 200 450 310 600        # three fingers at once
agent-device gesture tap 80 300 200 450 --count 20 --pause-ms 100 # repeated two-finger tap
```


A successful `click` or `press` means the action was sent to where the command found the target. It does not confirm that the element received it or that the screen changed. When the next step depends on it, add `--verify` (reports `changedFromBefore`), add `--settle` (returns the diff once the UI goes quiet), or follow with `wait <selector>`. Before you retry a failed interaction, see [Retry after a failed command](#retry-after-a-failed-command).

With `--verify`, `evidence.changedFromBefore` can be `true` even when the digest stays the same. The digest covers node types, labels and identifiers. Verification also compares the `checked`, `selected` and `enabled` states that the snapshot reports. It compares `value` only outside text fields. A surface transition reports `true` without comparing nodes. Without a baseline, the field is absent.

A switch flip counts when `checked` changes. A slider movement counts when the snapshot reports a new `value`. Android snapshots report `value` only for text fields, so moving a slider alone can leave `changedFromBefore` at `false`. An unrelated change such as a progress bar advancing can also give `true`.

`--settle` reads the tree in the same view as the refs you last read: the full tree after `snapshot`, the interactive view after `snapshot -i`.

On iOS Simulator, the default simulator snapshot includes the prediction strip in the measured keyboard area when it sits directly above the keys. A press by ref or selector on a row behind the strip fails with `tap_keyboard_occludes_target`. A raw-coordinate press still dispatches. If the last snapshot places the point behind the keyboard and outside its known controls, the command warns you.

After an action that animated the screen, a `click` or `press` on a ref or selector waits for the target to come to rest. If it does not, the command refuses with `target_still_moving` and nothing is pressed. Run `wait <selector>` on the target and retry, or add `--settle`. A refused `@ref` press needs a new `snapshot -i`, because the wait retires the ref. Presses at raw coordinates, and `click @ref` on the web, skip this check.

A raw-coordinate press has no ref to wait on and skips that check. To confirm that a coordinate press changed the screen, capture before and after, then diff:

```bash
agent-device screenshot --normalize-status-bar --out before.png
agent-device press 201 500
agent-device diff screenshot --baseline before.png --out diff.png --json
```

`diff screenshot` ranks the changed regions and writes the tinted diff PNG. Before you retry a coordinate press that produced no change, see [Screenshots](#media-and-logs).

On an iPhone or iPad, simulator or physical, in an app that fills the screen, a ref or selector press first runs a hit test at its point. When the hit test finds that another element covers the target, the press is not sent and refuses with `target_covered`. The hint names the covering element by its label or identifier. An unnamed cover is given only by its rect. When the cover lies inside the target's frame, the hint gives one recovery each for the target's own content, a nested control and an overlay. This can catch covers that `snapshot -i` does not show, such as an overlay that fades out on its own. A hit test that runs can also miss a cover: for a button in a SwiftUI `List`, an overlay in the same hosting view can take the touch while the press reports success. This was tested on iOS 26.2 and 27.1 simulators. [#5981](https://github.com/callstack/agent-device/issues/5981) reports a missed cover on an iOS 27.0 simulator. Physical devices are untested. A reported success does not prove the effect, so take a `screenshot` and check that the intended effect happened. A floating iOS toolbar, such as a bottom search bar, also takes touches in a narrow area around its frame. A ref or selector press beside one moves to a point of the target outside that area. When the target has no such point, the press is sent anyway, and the response adds `warningReason: "floating_bar_may_take_touch"` and a `warning`. Check the result, and if nothing changed, scroll the target clear of the toolbar, take a fresh `snapshot -i`, and retry. When the check cannot tell, the press refuses with `target_receiver_unconfirmed`. If the hint identifies a possible clipped target at a scroll edge, scroll it fully into view first. Take a new `snapshot -i` and retry. If it refuses again, inspect with `screenshot`. A coordinate press skips this check, so use one only at a point that the screenshot shows uncovered. These presses also skip the check: `find ... click`, replay steps that carry a target guard, Maestro replay taps, presses in WebDriver and Revyl cloud sessions, and presses in an app whose window does not fill the screen. No hit test runs for them, so they do not refuse for a cover that only the hit test would find.

On an iPhone or iPad, a SwiftUI Toggle can be as wide as its row, and only the switch inside it flips it. When iOS reports exactly one unnamed switch inside the Toggle, a ref or selector `press` or `click` on the Toggle is dispatched at that switch. Other shapes keep the usual point and can report `Tapped` without a flip, for example a button-style Toggle in a list or a Toggle combined with other views into one element. In an app whose window does not fill the screen, no hit test proves that an old ref still names the same row, so take a fresh `snapshot -i` first. When the switch is scrolled out of view and only a part of the row shows, the press refuses with `offscreen_ref` or `offscreen_selector`. A ref from a `--scope` snapshot can refuse with `target_covered` instead, because that snapshot leaves out the list. Scroll until the switch shows and retry with a selector or a fresh ref. In a list shorter than the screen, an XCTest snapshot cuts a switch at the edge of the list or leaves it out. The press on a cut switch refuses with `target_receiver_unconfirmed`. The press on a switch that is left out reports `Tapped` without a flip. `longpress` and `press --hold-ms` keep the usual point, because a hold can mean the row. This was tested on simulators. Physical devices and WebDriver sessions are untested.

When the snapshot marks the target as `[disabled]`, a ref or selector `press`, `click`, `longpress` or `find ... click` is still dispatched, because some apps act on a control that they draw as disabled. The response adds `warningReason: "target_disabled"` and a `hint`, which the CLI prints as a warning. Check the result before you go on. With `--settle` or `--verify`, both are left out when the screen changed. When the press moves to a parent of the target, the hint describes that parent, so a disabled target inside an enabled row adds none. One hint covers a whole ref plan, and it stays when the screen changed, because another key can have changed it. The error reason `target_disabled` is different: `find ... focus` and `find ... type` refuse a disabled text field, and nothing was sent.

On iOS, a press on a control nested inside a larger touch control, such as a swipe action beside its row, refuses with `target_not_hittable` when a touch at its point would reach another element. Reveal the control, for example by swiping its row, and take a new `snapshot -i`.

A comma-separated ref plan, such as `press @e13,@e14`, presses 2 to 16 refs as one command. Run `snapshot -i` first and copy the refs exactly. A refusal after the first press reports `details.dispatchedSteps`; plan again from a new `snapshot -i`. While script recording is armed, a plan needs `--no-record`. See `agent-device help press`.

If rotation stops repeated iOS presses, inspect the screen before you continue with the remaining presses.

### Text entry

<!-- generated:command fill -->

Replace text in a UI input.

```bash
agent-device fill <x> <y> <text> | fill <@ref|selector> <text> | fill <x y|@ref|selector> --text-stdin
```

| Option | What it does |
| --- | --- |
| `--delay-ms <ms>` | Delay between typed characters. Android sends text in bulk; for a one-time code split into boxes, type from the first box with 50. |
| `--record-as <VAR>` | Fill: send the live text but publish ${VAR} in an armed .ad recording |
| `--text-stdin` | Fill: read the text from stdin (max 64 KiB, one trailing newline removed) instead of argv |
| `--verify` | Capture cheap post-action evidence (AX digest, node counts, changedFromBefore) instead of a follow-up snapshot |

Also accepts: [common options](#common-options): `--settle`, `--settle-quiet <ms>`, `--timeout <ms>`, `--depth, -d <depth>`, `--scope, -s <scope>`, `--raw`.

Supported targets: [Tap, press, and fill](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help fill`.

<!-- /generated -->

<!-- generated:command type -->

Append text to the focused input.

```bash
agent-device type <text> [--delay-ms <ms>]
```

| Option | What it does |
| --- | --- |
| `--delay-ms <ms>` | Delay between typed characters. Android sends text in bulk; for a one-time code split into boxes, type from the first box with 50. |

Supported targets: [Type into the focused field](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help type`.

<!-- /generated -->

- `fill` replaces the field value. `type` appends to the focused field: use `fill @ref "text"` to target a field, or `press @ref` then `type "text"`.
- On an iOS simulator, `type "Now"` appends text to the focused reply field in an expanded notification. Press Send separately. If `type` detects an expanded notification but cannot confirm reply focus, it returns `TEXT_INPUT_NOT_FOCUSED` without typing or activating the app.
- On Android with ADB shell or the test IME, a split one-time code can lose digits before focus moves to the next box. Focus the first box (for example, `agent-device press 'id="otp-1"'`), then run `agent-device type 428193 --delay-ms 50`. `fill` can fail verification when no single box holds the full code.
- Use plain `fill` or `type` first. Add `--delay-ms` only for split code boxes, or for a debounced or search-as-you-type field that misses characters.
- `fill --text-stdin` keeps a secret out of process arguments. Pipe it with `printf %s`. Output shows the value as `${VAR}` with `--record-as <VAR>`, and as `[REDACTED]` otherwise. While script recording is armed, pass `--record-as <VAR>` or `--no-record`. Batch steps do not accept `--text-stdin`.
- `--text-stdin` and `--record-as` keep the text out of agent-device's own output and scripts. On iOS, XCTest's own logs and `.xcresult` bundle can still hold typed text, so use test-only credentials. See [Security and trust](/docs/security-trust).
- On iOS, a masked field that shows as many bullets as its placeholder can look empty after a failed clear, so `fill` can type next to the old text. Check the field after you fill a secure field.
- Android text entry is owned by agent-device. Do not fall back to raw `adb`, clipboard, or paste; if the backend cannot type non-ASCII text, report the gap. Android `fill` verifies the text and fails instead of retrying when the IME captures input.

Text-entry errors and what to do:

- `TEXT_INPUT_NOT_FOCUSED` (`type`, iOS `fill`): focus a visible text input and retry. If accessibility does not expose the input, focus it by coordinates. If the input you want already has focus, end editing with a visible control, then retry. When the tap of a `fill` does not focus the input, nothing is typed: run `snapshot -i`, then retry. For a custom input that shows a keyboard but does not report focus, `press` it, then use `type`.
- `NO_TEXT_INPUT_AT_POINT` (`no_text_input_at_point`, iOS `fill`): no text input is under the point, and nothing changed. A ref or selector fill aims at the center of its node, so run `snapshot -i` and pick the input node itself.
- `TEXT_INPUT_PROBE_UNAVAILABLE` (`text_input_probe_unavailable`, iOS `fill`): the runner could not look up the input, and nothing changed. Retry the fill.
- `TEXT_INPUT_SYNTHESIS_UNAVAILABLE` (iOS `type "\n"`): show the software keyboard, then retry.
- `TEXT_INPUT_COMMIT_NOT_OBSERVED` (iOS `fill`): the field may hold none, part, or all of the text. Run `snapshot -i`; if the field is wrong, retry `fill` with the `--delay-ms` value from the error hint.
- `TEXT_INPUT_COMMIT_NOT_OBSERVED` (iOS `type` with an empty read-back): the app may have consumed and cleared the input, or the entry may have been dropped. Text equal to the placeholder also reads back as empty. A masked field is not covered, because the runner treats password bullets as unreadable, not as empty. Inspect the resulting screen before entering more text.
- `TEXT_INPUT_CLEAR_NOT_OBSERVED` (iOS `fill`): the old text was not cleared, so nothing was typed. Inspect with `snapshot -i`, then retry `fill`.
- `TEXT_INPUT_SYNTHESIS_BUDGET_EXCEEDED` (iOS `fill`): the text is too long for one command, and nothing was typed. Fill up to the limit that the hint names, then append the rest with `type`. A longer timeout does not help.
- `TEXT_ENTRY_MISMATCH` (iOS `fill`): the field shows dropped characters or no change. App masks and filters can cause this too (`5` into `$0.00` can show `$0.05`). On a replacement `fill` of a readable field that does not show its placeholder string, `details.actual` reports the value the field holds (`${VAR}` or `[REDACTED]` for sensitive fills); it is absent when the field cannot be read or shows its placeholder string. Retry `fill` only if the field needs correction, with the `--delay-ms` value from the error hint.

When the error asks you to correct a field value, use `fill` to replace its contents.

On iOS, a single-line `fill` that ends in a submit key, or a field that disappears after typing, succeeds without verification. Assert the resulting screen.

`fill` returns `verification: "unconfirmed"` when the field's value differs from the request but no failure is proven, such as app formatting (`00 062 91 77` for `000629177`). Inspect `requested`, `before`, and `after`, then assert the value or the resulting screen:

```bash
agent-device wait 'id="field-phone" value="00 062 91 77"'
```

### Pointer and gestures

<!-- generated:command longpress -->

Hold a UI target to open a context menu.

```bash
agent-device longpress <x y|@ref|selector> [durationMs]
```

Aliases: `long-press`.

Also accepts: [common options](#common-options): `--settle`, `--settle-quiet <ms>`, `--timeout <ms>`, `--depth, -d <depth>`, `--scope, -s <scope>`, `--raw`.

Supported targets: [Long press](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help longpress`.

<!-- /generated -->

<!-- generated:command hover -->

Hover the pointer over a UI target (web only).

```bash
agent-device hover <x y|@ref|selector>
```

Also accepts: [common options](#common-options): `--settle`, `--settle-quiet <ms>`, `--timeout <ms>`, `--depth, -d <depth>`, `--scope, -s <scope>`, `--raw`.

Supported targets: [Hover and viewport size](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help hover`.

<!-- /generated -->

<!-- generated:command swipe -->

Fling between coordinates.

```bash
agent-device swipe <x1> <y1> <x2> <y2> [--count <n>] [--pause-ms <ms>] [--pattern one-way|ping-pong] [--settle] [--settle-quiet <ms>] [--timeout <ms>]
```

| Option | What it does |
| --- | --- |
| `--count <n>` | Repeat count for press, swipe and gesture tap series |
| `--no-post-gesture-stabilization` | Scroll, swipe, gesture swipe, open: skip the movement check and the stabilization wait that follow a gesture, and on a local iOS simulator the first-screen wait after an app launch; use it only when your own polling verifies the screen |
| `--pause-ms <ms>` | Delay between swipe or gesture tap iterations |
| `--pattern one-way\|ping-pong` | Swipe repeat pattern |

Also accepts: [common options](#common-options): `--settle`, `--settle-quiet <ms>`, `--timeout <ms>`.

Supported targets: [Gesture plans and swipes](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help swipe`.

<!-- /generated -->

<!-- generated:command gesture -->

Run pan, fling, swipe, pinch, rotate, transform, tap, drag, or path.

```bash
agent-device gesture <pan|fling|swipe|pinch|rotate|transform|tap|drag|path> ...
```

**`gesture pan`**

| Option | What it does |
| --- | --- |
| `--pointer-count <1\|2>` | Gesture pan: number of touch pointers (default 1) |
| `--hold-ms <ms>` | Press or gesture tap hold duration for each iteration; for gesture pan, the hold before the move |

**`gesture tap`**

| Option | What it does |
| --- | --- |
| `--count <n>` | Repeat count for press, swipe and gesture tap series |
| `--hold-ms <ms>` | Press or gesture tap hold duration for each iteration; for gesture pan, the hold before the move |
| `--pause-ms <ms>` | Delay between swipe or gesture tap iterations |

**`gesture fling`**

Reads no options.

**`gesture swipe`**

| Option | What it does |
| --- | --- |
| `--no-post-gesture-stabilization` | Scroll, swipe, gesture swipe, open: skip the movement check and the stabilization wait that follow a gesture, and on a local iOS simulator the first-screen wait after an app launch; use it only when your own polling verifies the screen |

**`gesture pinch`**

Reads no options.

**`gesture rotate`**

Reads no options.

**`gesture transform`**

Reads no options.

**`gesture drag`**

Reads no options.

**`gesture path`**

Reads no options.

Also accepts: [common options](#common-options): `--settle`, `--settle-quiet <ms>`, `--timeout <ms>`.

Supported targets: [Gesture plans and swipes](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help gesture`.

<!-- /generated -->

- Touch platforms refuse `hover`; use `longpress` for a hold. For `hover` on the web, see [Web Automation](#web-automation).
- Add `--settle` to a supported `swipe` or `gesture` to wait for the UI to go quiet after the final repetition. The diff compares with the last observed tree. Copy returned refs with their generation suffix. When the observation is inconclusive or the diff lacks your target, run `snapshot -i`.
- `swipe` is a fling. Content can coast past the swipe distance. For a small, controlled scroll, use `gesture pan` with a longer duration. It uses one pointer by default or two with `--pointer-count 2`. The app determines the final offset. To reach a target, use `scroll <direction> --until <selector>`. `gesture fling` is a fast directional throw. To update old scripts, see [Rewrite old gesture commands](/docs/migrating-gestures).
- `gesture pan --hold-ms <ms>` holds one pointer before it moves, for drag handles that expose no element and so no ref, such as reorder grips.
- `gesture drag source destination` holds one pointer from a selector or ref to another. It refuses coordinates; for a coordinate drag, use `gesture pan <x> <y> <dx> <dy> [ms] --hold-ms <ms>`. It and `--hold-ms` work on Android touch devices and iOS/iPadOS only.
- `gesture path '<json>'` moves one contact through 2 to 256 timed samples, so it can reverse, pause, or curve. The JSON object has `durationMs` and `samples`, each `{ "offsetMs": <ms>, "point": { "x": <x>, "y": <y> } }`. Offsets start at 0, strictly increase, and end at `durationMs`; a repeated point at a later offset holds the contact. It works where `gesture drag` works, and a recording replays every sample.
- `gesture pinch`, `gesture rotate`, `gesture transform`, and two-finger `gesture pan` work in Android, iOS, and iPadOS app sessions. iOS sessions through a WebDriver provider refuse them. A path that does not fit the viewport fails instead of being clamped. Use `orientation` to rotate the device.
- `swipe` and `gesture` coordinates use the units `snapshot` reports: points on Apple platforms and physical pixels on Android (dp when the Node.js client sets `coordinateUnit: 'dp'`), not screenshot pixels. A gesture that leaves the viewport fails with `GESTURE_TRAJECTORY_OUT_OF_BOUNDS`, and the message names the viewport size and the first point outside it. A `gesture pinch`, `rotate`, `transform`, or two-finger `pan` that cannot keep its fingers far enough apart in the viewport fails the same way, and its message names only the viewport.
- `gesture tap` touches 2 to 5 points at once in Android and iOS/iPadOS app sessions. WebDriver providers refuse it unless they declare `tapGesture` support. Three or more fingers can trigger iOS system gestures such as undo, so verify app state afterwards. Use `press` for one finger.
- On iOS, a long press, scroll, or swipe that fails with `synthesized_gesture_not_dispatched` sent nothing, so a retry is safe. `synthesized_gesture_outcome_unknown` means it may have run; check the screen first.
- On iOS, a one-finger `gesture pan` can cross into the keyboard area. Use it for an intended drag where the app supports interactive keyboard dismissal.
- Apps may not report exactly the requested pan, scale, and rotation. Verify app state, and prefer separate `gesture pan`, `gesture pinch`, or `gesture rotate` commands when exact values matter. See `agent-device help gestures`.

### Scroll

<!-- generated:command scroll -->

Scroll in a direction or to an edge.

```bash
agent-device scroll <direction|top|bottom|refresh> [amount] [--until <selector>] [--max-passes <n>] [--pixels <n>] [--duration-ms <ms>] [--settle]
```

| Option | What it does |
| --- | --- |
| `--duration-ms <ms>` | Scroll: pace the gesture over this duration when supported; tv-remote: hold the button this long (Android TV long-presses on any positive value) |
| `--pixels <n>` | Scroll: explicit gesture distance in pixels |
| `--until <selector>` | Scroll: repeat passes until the selector is visible on screen |
| `--max-passes <n>` | Scroll --until: maximum gestures |
| `--no-post-gesture-stabilization` | Scroll, swipe, gesture swipe, open: skip the movement check and the stabilization wait that follow a gesture, and on a local iOS simulator the first-screen wait after an app launch; use it only when your own polling verifies the screen |

Also accepts: [common options](#common-options): `--settle`, `--settle-quiet <ms>`, `--timeout <ms>`.

Supported targets: [Scroll](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help scroll`.

<!-- /generated -->

Things to know:

- A scroll does not land on an exact position. The amount is a fraction of the viewport (`0.5` is half), and the app's scroll physics decide the final offset.
- To reach an off-screen element, use `scroll down --until <selector>`. It also works in `.ad` scripts on any screen size; see [Replay and E2E testing](/docs/replay-e2e). For a long list, raise `--max-passes`. If the request times out, inspect the screen and search again.
- `--settle` returns the settled diff with new refs, so you do not need another `snapshot -i` before the next action.
- Read `movement` in the result: `moved`, `at-edge`, `unchanged`, or `unobserved`. If `movement` is `unobserved` or missing on a single directional scroll, the distance describes the gesture sent. Check the screen before assuming the content moved. After `scroll refresh`, `unchanged` means that nothing changed on screen, not that a refresh found nothing new. Check the app's refresh indicator or content.
- `scroll refresh` is one slow pull down. On Android and iOS, it starts inside the scroll container when the current snapshot identifies one.
- On touch platforms (not the watchOS Digital Crown or desktop wheel scrolls), a directional scroll keeps its length and moves its start out of the outer 20% of the screen on its axis, where bottom bars, tab bars, and floating composers sit. It moves only as far as the edge padding allows, and a scroll container can still clamp, shorten, or move the swipe. On iOS, the built-in Apple runner uses the captured list and overlapping controls to choose a clear start for vertical scrolls, including refresh and repeated passes. WebDriver, Appium, and Revyl do not use this overlap information. When an `up` or `down` scroll moves nothing and its start lay on an element over the list, the `scroll_no_progress` refusal names that element in `details.swipeStartedOn`. Start a `swipe x1 y1 x2 y2` inside the list instead.
- With a keyboard up, the scroll stays above the keyboard and leaves it open. If too little room is left, end editing first: on Android, use `keyboard dismiss`; on iOS, use a visible dismissal control.
- A refused scroll names its cause in `details.reason`, and the hint gives the next step; see [error reasons](/docs/error-reasons#scroll). Run `scroll top` after `scroll_refresh_not_at_top`. Other reasons: `tap_keyboard_occludes_target`, `scroll_keyboard_occludes_surface`, `scroll_no_progress`, `scroll_until_pass_limit`, `scroll_until_edge_reached`, `scroll_until_no_progress`, `scroll_until_capture_unreadable`, `scroll_until_app_not_foreground`, `scroll_edge_pass_limit`, `scroll_edge_no_progress`, `scroll_edge_capture_unreadable`, `scroll_max_passes_requires_until`, and `scroll_max_passes_invalid`.
- On Android, in a session with an app, `scroll --until` fails with `scroll_until_app_not_foreground` when a capture shows the launcher, or when the foreground app changes between passes, for example after a crash. It can start in another app, such as a browser tab, photo picker, or Settings screen that the app opened.
- On iOS, `scroll down --until` continues past a match behind the keyboard when the match is in a list with hidden content above or below, and the capture reports a measured frame (`visible`) or derives one from docked keys (`derived`, `docked-tree`). A visibility flag alone or missing geometry cannot establish coverage. If scrolling stalls or the passes run out with the match still covered, the command fails with `tap_keyboard_occludes_target`. End editing and retry. A fixed control behind the keyboard, such as a tab bar item, ends the search without a scroll.
- `--no-post-gesture-stabilization` is for a caller that polls the screen itself, such as a test runner. Without your own polling, the next read can return a tree that is still moving. In the Node client or a batch step, pass `postGestureStabilization: false`. To apply it to every command, set `postGestureStabilization` to `false` in your user config, or set `AGENT_DEVICE_POST_GESTURE_STABILIZATION=0`.

## Retry after a failed command

When a command fails, read `error.details.dispatched` before you retry:

- `no`: the action never reached the device. Check `details.reason` before you retry.
- `unknown`: the action may have landed. Take a snapshot before you retry; a blind retry can tap, type, or navigate twice.
- Missing: no guarantee. Treat it as `unknown`.

Read-only commands such as `get`, `snapshot`, and `wait` report `no`. Once any step of a request reached the device, the failure is `unknown`.

For a failed `batch` or `replay`, check completed steps and `details.dispatchedSteps` first, because earlier steps may have run. A step refused with `bounded_composite_resource_unsupported` must run as a separate command: run it with its original arguments and the same `--session`. `details.standaloneCommandName` names the command but is not a complete command line.

An Apple runner that returns `COMMAND_ALREADY_FINISHED` cannot replay that command's outcome. Run `snapshot -i` to see the result before you send another interaction.

[Error reasons](/docs/error-reasons) lists the typed reasons by command and subsystem. These refusals carry `dispatched: no`, so nothing ran:

- `session_or_device_selector_required`: open a session or pass `--platform`.
- `named_session_not_found`: the daemon was replaced or restarted, or the name is wrong. Run `agent-device session list` to see the sessions visible to your request. A leased session appears only when the request sends its lease id. Some commands report the same cause as `SESSION_NOT_FOUND` without a reason.
- `session_app_required`: run `open <app>`, or name the app, as in `settings clear-app-state com.example.app`.
- `app_not_installed`: run `apps --all` for the exact bundle id or package, or install the app.
- `malformed_request`: fix the client that built the request; resending it unchanged fails the same way.
- `remote_daemon_unavailable` means the remote daemon was unavailable or too little time remained to send the command and receive its reply. The client reports `dispatched: no`. A refused connection fails immediately. For commands with a timeout, the client retries a timed-out or 5xx `/health` check for up to five seconds, including the first probe. This counts toward the command timeout. Make the daemon reachable, or clear `--daemon-base-url` or `AGENT_DEVICE_DAEMON_BASE_URL`. For a saved `connect` connection, run `disconnect` to return to the local daemon.
- `webdriver_route_unsupported`: the device cloud's driver does not implement the route. The limit is the driver, not the device.
- `find` with no match (`COMMAND_FAILED`, `selector_not_found`): no `find` action ran. Run `snapshot -i` to see the current elements, or scroll first if the element may be off-screen.

iOS runner refusals carry a typed `error.details.reason` too:

- `runner_busy`: the runner ran nothing. Retry the command.
- `runner_main_thread_timeout`: the action may still land (`dispatched: unknown`). Take a snapshot before you retry.
- `synthesized_gesture_not_dispatched` and `synthesized_gesture_outcome_unknown`: see [Pointer and gestures](#pointer-and-gestures).

The reasons that `back`, text entry, and `keyboard` report are listed under those commands.

## Find (semantic)

<!-- generated:command find -->

Find an element and act.

```bash
agent-device find <locator|text> [action] [value] [--first|--last]
```

| Option | What it does |
| --- | --- |
| `--record` | Force-record this action into a repair-armed heal; per-invocation only, the retired config key "record" no longer opts in (mutually exclusive with --no-record) |
| `--first` | Find: pick the first match when ambiguous |
| `--last` | Find: pick the last match when ambiguous |

Also accepts: [common options](#common-options): `--depth, -d <depth>`, `--raw`.

Supported targets: [Refs, selectors, element lookup, and attribute reads](/docs/capabilities#inspect-and-verify-the-ui).

Exact behavior: `agent-device help find`.

<!-- /generated -->

```bash
agent-device find "Sign In" click
agent-device find label "Email" fill "user@example.com"
agent-device find role button click
agent-device find "Follow" list
```

`find` locates an element by text, label, or role and runs an action on it (`click` by default). See [Selectors](/docs/selectors) for the action list, ambiguous matches, and `--first`/`--last`.

## Assertions

<!-- generated:command is -->

Check a UI predicate on a selector.

```bash
agent-device is <predicate> <selector> [value] [--depth, -d <depth>] [--scope, -s <scope>] [--raw]
```

| Option | What it does |
| --- | --- |
| `--record` | Force-record this action into a repair-armed heal; per-invocation only, the retired config key "record" no longer opts in (mutually exclusive with --no-record) |

Also accepts: [common options](#common-options): `--depth, -d <depth>`, `--scope, -s <scope>`, `--raw`.

Supported targets: [Refs, selectors, element lookup, and attribute reads](/docs/capabilities#inspect-and-verify-the-ui).

Exact behavior: `agent-device help is`.

<!-- /generated -->

```bash
agent-device is visible 'role="button" label="Continue"'
agent-device is exists 'id="primary-cta"'
agent-device is absent 'label="Loading..."'
agent-device is hidden 'text="Loading..."'
agent-device is editable 'id="email"'
agent-device is selected 'label="Wi-Fi"'
agent-device is checked 'role=switch label="Wi-Fi"'
agent-device is text 'id="greeting"' "Welcome back"
```


- `is` exits non-zero when the predicate fails. It takes selectors, not refs like `@e3`.
- Supported predicates are `visible`, `hidden`, `exists`, `absent`, `editable`, `selected`, `checked`, `focused`, and `text`.
- `is text` compares the same text that `get text` prints. When a selector matches several elements, both answer only if every match shows the same complete, non-empty text; otherwise they fail with `AMBIGUOUS_MATCH`.
- `is visible` passes when the element is in the visible viewport. `is exists` only checks that the selector matches.
- `is checked` passes only on a switch, checkbox, or radio that is explicitly checked. An iOS `mixed` state fails it.
- `is absent` requires zero matches in a complete, readable, settled capture. It refuses `--scope` and `--depth`. Hidden matches still count if the capture includes them.
- On web, `is absent` and `wait absent` check `data-testid` in the page and readable frames, even without snapshot refs. They skip CSS-hidden elements and cross-origin frames. For compound selectors such as `id=toast text=Saved`, the snapshot must account for every rendered occurrence of the ID to prove absence.
- Any other predicate about one element fails with `AMBIGUOUS_MATCH` when the selector matches several nodes; that is not a missing element. The error lists up to five candidate refs, so you can act on one directly. See [Selectors](/docs/selectors#find-an-element).
- On iOS, React Native text appears as two nodes with the same label. `is`, `get attrs`, and replay treat the pair as one; `find ... list` and `snapshot --json` show both.
- On the web, static page text is readable by `wait text`, `find text`, `get text`, and `text=`, but it has no ref and is never a tap target. Use `text=` for page text, or add `editable=true` to name a field.
- The first read after a scroll or swipe can report `postGestureOutcome`. With `kind: "unsettled"` or `"loading"`, a miss does not prove absence, so read again. With `kind: "no-effect"`, nothing changed: the list may be at its edge or ignore synthesized scrolls, and a `swipe x1 y1 x2 y2` inside it can move it.

## Replay

<!-- generated:command replay -->

Replay a recorded session or Maestro flow (plugin, install separately).

```bash
agent-device replay <path> | replay export <file.ad> [--out <path>]
```

| Option | What it does |
| --- | --- |
| `--force, --overwrite` | Overwrite an existing --save-script target instead of refusing |
| `--metro-host <host>` | Session-scoped Metro/debug host hint |
| `--metro-port <port>` | Metro port. On open with a local daemon, a port alone verifies this project and forwards localhost on Android ADB and Limrun iOS until close or disconnect |
| `--bundle-url <url>` | Session-scoped bundle URL hint |
| `--test-ime` | open/test/replay: activate the headless Android test IME for deterministic Unicode text entry (default on for emulators; opt-in on real devices; on test/replay it applies to the sessions the flow opens) |
| `--no-test-ime` | open/test/replay: keep the real Android keyboard even on emulators (opt out of the headless test IME; on test/replay it applies to the sessions the flow opens) |
| `--save-script [path]` | Arm a repair transaction from this replay (ADR 0012): recording starts at step 1, and the healed script commits when the repair-armed session tears down (close, close --save-script, or idle-reap). Independent of the open/close authoring arm-on-open. Optional custom output path. |
| `--update, -u` | Replay: retired as a rewrite (ADR 0012) — never edits the .ad file; every divergence already carries ranked selector suggestions, --update or not |
| `--from <n>` | Replay: resume at 1-based plan step n, skipping 1..n-1 without executing them (requires --plan-digest; see a divergence report's resume field). replay only, not test |
| `--plan-digest <sha256>` | Replay: the plan digest a --from resume must match (from a prior divergence report); mismatch, edits, or include/platform-expansion changes fail INVALID_ARGS before any action |
| `--keep-session` | Replay: leave the session active by suppressing exactly an authored terminal close in a native .ad script; replay only, not test or Maestro YAML |
| `--maestro` | Replay: treat input as a supported Maestro YAML subset; unsupported syntax fails loudly. Requires the @agent-device/maestro plugin, install separately. See agent-device help maestro for commands and boundaries |
| `-e KEY=VALUE, --env KEY=VALUE` | Replay/Test: inject or override a ${KEY} variable for the script (repeatable) |

Also accepts: [common options](#common-options): `--timeout <ms>`, `--out <path>`.

Exact behavior: `agent-device help replay`.

<!-- /generated -->

<!-- generated:command test -->

Run replay test suites (plugin, install separately).

```bash
agent-device test <path-or-glob>...
```

| Option | What it does |
| --- | --- |
| `--metro-host <host>` | Session-scoped Metro/debug host hint |
| `--metro-port <port>` | Metro port. On open with a local daemon, a port alone verifies this project and forwards localhost on Android ADB and Limrun iOS until close or disconnect |
| `--bundle-url <url>` | Session-scoped bundle URL hint |
| `--test-ime` | open/test/replay: activate the headless Android test IME for deterministic Unicode text entry (default on for emulators; opt-in on real devices; on test/replay it applies to the sessions the flow opens) |
| `--no-test-ime` | open/test/replay: keep the real Android keyboard even on emulators (opt out of the headless test IME; on test/replay it applies to the sessions the flow opens) |
| `--hide-touches` | Record, test --record-video: skip touch-overlay post-processing for faster raw videos; on record stop it skips the overlay for that recording only |
| `--update, -u` | Replay: retired as a rewrite (ADR 0012) — never edits the .ad file; every divergence already carries ranked selector suggestions, --update or not |
| `--maestro` | Replay: treat input as a supported Maestro YAML subset; unsupported syntax fails loudly. Requires the @agent-device/maestro plugin, install separately. See agent-device help maestro for commands and boundaries |
| `-e KEY=VALUE, --env KEY=VALUE` | Replay/Test: inject or override a ${KEY} variable for the script (repeatable) |
| `--fail-fast` | Test: stop the suite after the first failing script; with sharding, each shard stops independently |
| `--retries <n>` | Test: retry each failed script up to n additional times |
| `--record-video` | Test: record each replay attempt to recording.mp4 in its attempt artifacts |
| `--artifacts-dir <path>` | Test: root directory for suite artifacts |
| `--reporter <name-or-path>` | Test: add a replay suite reporter; use default, junit:&lt;path>, or a custom reporter path such as ./reporter.mjs or an absolute path (repeatable) |
| `--report-junit <path>` | Test: compatibility alias for --reporter junit:&lt;path>. Requires a non-empty path. |
| `--shard-all <n>` | Test: run the full suite on each of n devices; combine with --device id1,id2 for explicit connected devices; AD_SHARD_INDEX is zero-based |
| `--shard-split <n>` | Test: split runnable suite entries across n devices; AD_SHARD_INDEX is zero-based |

Also accepts: [common options](#common-options): `--timeout <ms>`.

Exact behavior: `agent-device help test`.

<!-- /generated -->

```bash
agent-device open Settings --platform ios --session e2e --save-script [path]
agent-device replay ./session.ad      # Run deterministic replay from .ad script
agent-device test ./suite             # Run every .ad file in a folder or glob serially
agent-device test ./suite --timeout 60000 --retries 1
agent-device replay ./session.ad --from 4 --plan-digest <sha256>   # Execute step 4; if already completed, use the next safe index with this digest
agent-device replay ./session.ad --keep-session   # Suppress its terminal close and continue interactively
```

- `replay` reads script paths on the calling machine, so the same command works with a local or remote daemon.
- `test` runs a serial suite and streams `pass`/`fail`/`skip` on stderr (`--verbose` prints every result). `--platform` filters by each script's `context platform=...` header, `--timeout` and `--retries` (max `3`) apply per attempt, and artifacts default to `.agent-device/test-artifacts`.
- Commands in a test attempt share its deadline. If the parent request has an earlier deadline, that deadline applies.
- A failing step returns a `REPLAY_DIVERGENCE` report with the `--from` step and `--plan-digest` to resume from. See [Resume a failed replay](/docs/replay-e2e#resume-a-failed-replay).

See [Replay and E2E testing](/docs/replay-e2e) for recording and CI workflow details, and [Run Maestro flows](/docs/run-maestro-flows) for Maestro YAML.

## Batch

<!-- generated:command batch -->

Run multiple commands.

```bash
agent-device batch [--steps <json> | --steps-file <path>]
```

| Option | What it does |
| --- | --- |
| `--steps <json>` | Batch: JSON array of {"command","input"} steps |
| `--steps-file <path>` | Batch: read steps JSON from file |
| `--on-error stop` | Batch: stop when a step fails |
| `--max-steps <n>` | Batch: maximum number of allowed steps |

Also accepts: [common options](#common-options): `--out <path>`.

Exact behavior: `agent-device help batch`.

<!-- /generated -->

```bash
agent-device batch --steps-file /tmp/batch-steps.json --json
agent-device batch --steps '[{"command":"open","input":{"app":"settings"}}]'
```

- `batch` runs a JSON array of `{ command, input, runtime? }` steps in a single daemon request and stops at the first failing step.
- In non-JSON mode, successful batches print a short per-step summary.

See [Batching](/docs/batching) for payload format, response shape, and usage guidelines.

## Build and verify an iOS app

<!-- generated:command build -->

Preview sources or request an iOS build.

```bash
agent-device build [--platform apple|android|harmonyos|vega|linux|web|ios|macos] [--builder <id>] [--scheme <name>] [--configuration debug|release] [--xcode <version>] [--max-build-minutes <n>] [--build-key-env <name>] [--max-usd <decimal>] [--send-source] [--send-file <path>] [--env <name>]
```

| Option | What it does |
| --- | --- |
| `--max-usd <decimal>` | Connect cloud and DeviceRouter builds: cap the charge in USD, for example 0.50 |
| `--platform apple\|android\|harmonyos\|vega\|linux\|web\|ios\|macos` | Platform to target (`apple` aliases the Apple automation backend) |
| `--builder <id>` | build: use your own account with this installed provider |
| `--scheme <name>` | build: Xcode scheme. Required with --builder; otherwise only when the project shares several |
| `--configuration debug\|release` | build: choose a configuration. React Native and Expo apps default to release |
| `--xcode <version>` | build: use an Xcode version installed on the build machine, such as 27 or 27.1 |
| `--max-build-minutes <n>` | build: with --builder, set the vendor-enforced build limit in minutes. Queueing and preparation may add time |
| `--build-key-env <name>` | build: with --builder, name the environment variable holding the build account key |
| `--send-source` | build: approve uploading the staged source and starting a billable build |
| `--send-file <path>` | build: include one exact repository-relative path, even if ignored or sensitive (repeatable) |
| `--env <name>` | build: pass this environment variable to dependency install and compile. Name only, never a value (repeatable) |

Exact behavior: `agent-device help build`.

<!-- /generated -->

Sign in with `agent-device auth login` or set `AGENT_DEVICE_CLOUD_API_KEY`, then run these commands in the folder of your app:

```bash
agent-device build --platform ios
agent-device build --platform ios --send-source --max-usd <amount from the preview>
```

The first command is a preview. It shows the files, who pays, the most the build can cost and the command to run next, with that amount in `--max-usd`. DeviceRouter receives the platform and nothing about your source. The second command approves the build up to that amount. It sends the source, builds the app and downloads it. With a booted simulator, it then installs and opens the app. Without one, it saves the app and prints the install command. Only accounts with builds enabled can use it; other accounts get `build_not_enabled`.

- **Cost.** The build does not start if DeviceRouter can charge you more than `--max-usd`. Without `--max-usd`, it starts at the current quote. `--max-usd 0` approves only a build that DeviceRouter does not charge you for. If a quote is no longer valid, `build_quote_changed` asks you to run the command again. The final cost appears after the result if it is ready by then. Otherwise, team owners find it under Billing in the DeviceRouter dashboard.
- **Configuration.** React Native and Expo apps default to a release build, and other projects to a debug build. With `--configuration debug`, keep Metro running so that a React Native app can load. Builds support only the `Debug` and `Release` configurations.
- **Scheme.** Add `--scheme` if the project shares several.
- **Dependencies.** The build installs the dependencies of the Git root, and also those of a React Native or Expo app in a subfolder that has its own lockfile. If a folder above the app declares a workspace, only the Git root is installed, unless the app folder has its own `pnpm-workspace.yaml`. The build uses the package manager versions of the build machine and does not read a version pinned in `packageManager`.
- **Node.js.** The build uses the Node.js version of the build machine. It does not read `.nvmrc` or `engines`.

The CLI ends the build machine after success, failure or Ctrl-C. If it cannot confirm that, the output says that the machine may still run. If the CLI is killed, DeviceRouter ends the machine within a few minutes. `build_machine_lost` means that the machine stopped early. Run the command again to start a new build.

The secret check looks at file names only. With `--send-source`, the CLI stages the working files again and tells you before upload whether it will install the app. It never books a simulator.

To build with your own provider account, add `--builder`, `--scheme`, `--max-build-minutes` and the name of the build account key variable with `--build-key-env`. Device credentials do not select the build account. A preview with `--builder` stays offline. See [Build an iOS app with Limrun](/docs/limrun#build-an-ios-app) for an example.

If you select a device, target, simulator set, session (including `AGENT_DEVICE_SESSION`), daemon, saved connection or lease, the CLI requires a booted iOS simulator with `install`, `open` and `snapshot`. If it cannot use that target, it stops before upload. With no selection, it checks for booted iPhone and iPad simulators. If several match, select one explicitly. If a booted simulator lacks a required command, the CLI stops before upload.

For hosted devices, **build first, then connect and install**. This avoids paying for an idle simulator during compilation. With no selection and no booted iPhone or iPad simulator, the build succeeds with `data.stage` set to `built`. The app stays in a private folder without being installed or opened. After connecting, run the printed install command. Add `--session <name>` for a named connection. In JSON, use `data.artifactPath` and `data.installCommand`. Remove the file when you finish.

If the plugin store or a module registered for the builder fails to load, `build_plugin_load_failed` includes the load error and any available repair instructions. If the CLI cannot read a selected catalog plugin’s `package.json`, it reports `plugin-unavailable`. Run `agent-device plugins list --json` to inspect the installed plugins. If a loaded plugin lacks build support, update it or choose another builder.

For a hosted simulator, pass its `--session`. For a local simulator, use a separate local session with `--session` and select a booted simulator with `--udid`. If the selected name or UDID does not match the booked device, the build stops before upload. Omit `--ios-simulator-device-set` for cloud bookings.

Before checking the device, `build` renews or replaces the daemon lease for the same `connect cloud` booking. If the booking has ended, the CLI stops before upload. A build never books a new device. The CLI renews the lease from source staging through verification. A vendor can still end an idle simulator during a long build. Hosted Limrun and Revyl simulators can expire after five idle minutes. If renewal fails, the build continues and the CLI still tries to install the download. If the device is gone, `build_lease_lost` names the saved file. Run `agent-device disconnect` in that session, then connect again and run the printed install command.

While the builder runs, press Ctrl-C to stop renewing the lease and request build cancellation. The CLI waits up to 10 seconds for confirmation. Press Ctrl-C again to stop waiting. The job may still be running if you leave before confirmation. If the builder returns the app during the wait, the cancellation error includes the saved path and install command.

When a simulator is available, install checks the download and returns the bundle ID to open. The first snapshot must succeed without activating the target. The simulator’s reported capabilities determine the result in `data.stage`:

- `confirmed` — On simulators that support `prepare`, including Limrun iOS, the CLI starts the iOS runner. It must report `runningForeground` for the same bundle in the same session. A system sheet the app opens, such as a web sign-in, is fine if the app remains in the foreground. A failed runner check fails verification.
- `opened` — On simulators without `prepare`, including Revyl iOS, the app was installed and opened. The device cannot confirm that it stays in the foreground.

If install or verification fails or you cancel during those steps, the CLI keeps the download in a private folder. Check the file before you retry with the printed `agent-device install` command. Remove it when you finish. With `--json`, read `error.details.stage`, `error.details.artifactPath` and `error.hint`. The CLI removes the download after `opened` or `confirmed`.

A successful build can still have a job warning. Check the build and job IDs before retrying. With your own account, the vendor enforces `--max-build-minutes` on the build even if contact is lost. Some builders take additional time for queueing and preparation. A lost create reply leaves `error.details.job.state` as `unknown` until the job ID is known. Only a definite refusal reports `not-started`. Warnings about retained files are separate from compute status.

A build uses the default Xcode of the build machine. To use another one, add `--xcode`: `27` picks the newest release of that major and `27.1` is exact. Only versions installed on the build machine work, and the builder plugin must support `--xcode`. An older Expo or React Native app can build with Xcode 27 but exit at launch, because apps built with it must use the UIScene life cycle. Update the app, or build with `--xcode 26`.

Run `build` inside a Git working tree. For example, use `agent-device build --send-file ios/LocalSettings.plist --send-file assets/local.png --json` to include two local files. The preview shows edited files, files you name with `--send-file`, omissions and totals. Text shows a count for missing files and up to 20 paths per other omission reason. Explicitly included untracked files count as edited. Use `--json` for the full list. If the preview cannot remove its temporary copy, a warning names the folder. The preview uploads no source and incurs no charges.

- The source includes the whole repository. `projectDir` gives the current directory relative to its root. The preview uses your working files, marks edits and keeps tracked files even when they match an ignore rule.
- The preview counts omitted untracked files. With `--json`, `data.untracked` lists their paths. Both exclude ignored files. To include a file, repeat `--send-file` with its exact path relative to the repository root. Directories and globs do not select files.
- Git filters other than `lfs` and the `ident` attribute can hide local edits, as can `--skip-worktree` and `--assume-unchanged`. The preview omits these files as `hidden-edits`. If you include one with `--send-file`, the preview marks it edited without comparing its contents.
- The preview omits likely secrets even when tracked. The case-insensitive filename check covers `.env`, `.env.*`, `.envrc`, `*.env`, `credentials.json`, `.npmrc`, `.netrc`, `id_rsa`, `id_ecdsa`, `id_ed25519` and the extensions `.pem`, `.key`, `.p8`, `.p12`, `.pfx`, `.mobileprovision`, `.keystore` and `.jks`. `GoogleService-Info.plist` and `google-services.json` follow the ordinary tracking rules. Review all files for secrets. The check uses names only. A project `.npmrc` can contain a registry token.
- Links need a target in the staged tree. A link outside the repository, a submodule or a selected Git LFS pointer stops the preview. For pointers, run `git lfs pull` and retry.
- With `--json`, `data.files` lists each path, byte count, edit status and link target when applicable. `data.omitted` gives each omitted tracked path and its reason (`secret`, `missing`, `hidden-edits` or `target-omitted`).

### Pass environment variables to a build

If a build needs a private package token or an upload key, name its environment variable with `--env`. Repeat the option for each variable:

```bash
agent-device build --platform ios --env GITHUB_TOKEN --env SENTRY_AUTH_TOKEN
```

The CLI reads the values from the environment of the command. It does not read `.env` files. `--env` takes only names, because a value in an argument can stay in your shell history. An unset or empty variable stops the command before a machine starts. The preview lists the names. With a DeviceRouter login, its next command includes them.

Pass only what the build needs:

- The values go to the build provider. Every script in the build can read them, including scripts from packages.
- A value that the app bundles, such as `EXPO_PUBLIC_*`, ends up in the app.
- The CLI hides the values in its output, to protect logs from an accidental print. It does not hide a changed form such as base64, a value that a script disguises on purpose, or a value under 8 characters. The preview warns about short values.
- Do not print secrets in build scripts, because the build provider may keep the build output.

A variable that contains an agent-device credential or the build account key is refused. If the builder plugin does not support `--env`, the CLI stops before the build starts.

### Build timings

After a successful build, the CLI shows the total elapsed time and the two longest measured stages. With `--json`, read `data.timings` on success or `error.details.timings` after a failure or cancellation. A stage that was running when the command stopped counts up to that moment. Time between stages contributes only to the total.

Each entry has a `stage` and a duration in whole milliseconds, for example `{"stage":"compiling","ms":18500}`. The CLI measures `staging`, `installing` and `opening`. Only simulators with `prepare` run `verifying`. Builders can report `queued`, `preparing`, `uploading`, `compiling` and `downloading`. Stages appear in the order they first ran. Repeated stages add to their first entry. Unreported stages are absent, so the entries can add up to less than the total.

### Cloud build receipts

When you build on a saved `connect cloud` session, the CLI sends at most one receipt to the cloud session API after printing the result. A build that is refused while the CLI restores the booking sends none. Previews, builds without a device, local simulators and direct vendor connections send no build receipt.

The receipt contains a random attempt ID, the builder (`limrun`, `runcloud`, `revyl` or `other`), CLI version, platform, outcome, total milliseconds and nonzero stage times. It includes the configuration and known builder version when available. Failed and canceled builds can include the last stage, and failures can include a reason code.

The receipt excludes project names, paths, file names, bundle IDs, scheme names, messages, vendor job IDs and keys. With a stored login, the CLI renews access before the build and skips the receipt if that access expires before the build finishes. It also skips the receipt if another command is using the stored login or fewer than 15 seconds remain on the booking. The CLI waits up to one second for delivery. It never saves or retries a build receipt. Delivery does not affect the command result.

Set `AGENT_DEVICE_NO_CLOUD_RECEIPTS=1` to disable both build and readiness receipts. The CLI still checks availability before booking a device.

## App install (in-place)

<!-- generated:command install -->

Install an app binary from a path.

```bash
agent-device install <path> | install <app> <path> [--os <version|range>] [--image-tag <tag>] [--device-mode <slim|full>] [--device-baseline <name>] [--device-needs <feature,...>] [--physical]
```

| Option | What it does |
| --- | --- |
| `--os <version\|range>` | Proxy lease: OS version or range the backend picks the device by (Android: API level); refused without such a backend |
| `--image-tag <tag>` | Proxy lease: Android system image tag the backend picks the device by; refused without such a backend |
| `--device-mode <slim\|full>` | Proxy lease: iOS simulator mode (slim or full) the backend leases; refused without such a backend |
| `--device-baseline <name>` | Proxy lease: saved device state (baseline) the backend restores on the leased device; refused without such a backend |
| `--device-needs <feature,...>` | Proxy lease: slim simulator features to keep running, for example push,contacts; refused without such a backend |
| `--physical` | Proxy lease: ask the backend for a physical device instead of a simulator or emulator; refused without such a backend |

Supported targets: [Install and reinstall an app](/docs/capabilities#apps-and-devices).

Exact behavior: `agent-device help install`.

<!-- /generated -->

```bash
agent-device install com.example.app ./build/app.apk --platform android
agent-device install com.example.app ./build/MyApp.app --platform ios
agent-device install ./build/entry-default-signed.hap --platform harmonyos
```

- `install <app> <path>` installs without uninstalling first and keeps app data where the platform allows. Use it for upgrade flows.
- It supports Android devices and emulators, iOS simulators, CoreDevice iOS devices, and HarmonyOS devices. On xctrace-only devices, install the app with Xcode before you open it by bundle ID.
- On iOS, the provider’s bundle ID takes precedence. If the provider omits it, the daemon tries to read `CFBundleIdentifier` from the local or uploaded app. An unreadable identity does not undo a successful install.
- Formats: Android `.apk`/`.aab`, iOS `.app`/`.ipa`, HarmonyOS `.hap`. For an `.ipa` with several app bundles, `<app>` picks one by bundle id or name.
- `.aab` needs `bundletool` in `PATH`, or `AGENT_DEVICE_BUNDLETOOL_JAR=<absolute-path-to-bundletool-all.jar>` with `java` in `PATH`.
- Remote daemons upload local app files for you. Prefix the path with `remote:` to use a path on the daemon host. A public remote daemon refuses host paths with `REMOTE_HOST_INPUT_DENIED`.

## App reinstall (fresh state)

<!-- generated:command reinstall -->

Replace an installed app with a new build.

```bash
agent-device reinstall <app> <path> [--os <version|range>] [--image-tag <tag>] [--device-mode <slim|full>] [--device-baseline <name>] [--device-needs <feature,...>] [--physical]
```

| Option | What it does |
| --- | --- |
| `--os <version\|range>` | Proxy lease: OS version or range the backend picks the device by (Android: API level); refused without such a backend |
| `--image-tag <tag>` | Proxy lease: Android system image tag the backend picks the device by; refused without such a backend |
| `--device-mode <slim\|full>` | Proxy lease: iOS simulator mode (slim or full) the backend leases; refused without such a backend |
| `--device-baseline <name>` | Proxy lease: saved device state (baseline) the backend restores on the leased device; refused without such a backend |
| `--device-needs <feature,...>` | Proxy lease: slim simulator features to keep running, for example push,contacts; refused without such a backend |
| `--physical` | Proxy lease: ask the backend for a physical device instead of a simulator or emulator; refused without such a backend |

Supported targets: [Install and reinstall an app](/docs/capabilities#apps-and-devices).

Exact behavior: `agent-device help reinstall`.

<!-- /generated -->

```bash
agent-device reinstall com.example.app ./build/app.apk --platform android
agent-device reinstall com.example.app ./build/MyApp.app --platform ios
```

- `reinstall <app> <path>` uninstalls and installs in one command, for login resets and repeatable test setup. Device coverage, formats, and remote upload match `install`.
- On iOS and Android, if the new archive cannot be unpacked, the installed app and its data stay. An install failure after the uninstall can still leave the app removed.

## App uninstall

<!-- generated:command uninstall -->

Remove an installed app.

```bash
agent-device uninstall <app> [--os <version|range>] [--image-tag <tag>] [--device-mode <slim|full>] [--device-baseline <name>] [--device-needs <feature,...>] [--physical]
```

| Option | What it does |
| --- | --- |
| `--os <version\|range>` | Proxy lease: OS version or range the backend picks the device by (Android: API level); refused without such a backend |
| `--image-tag <tag>` | Proxy lease: Android system image tag the backend picks the device by; refused without such a backend |
| `--device-mode <slim\|full>` | Proxy lease: iOS simulator mode (slim or full) the backend leases; refused without such a backend |
| `--device-baseline <name>` | Proxy lease: saved device state (baseline) the backend restores on the leased device; refused without such a backend |
| `--device-needs <feature,...>` | Proxy lease: slim simulator features to keep running, for example push,contacts; refused without such a backend |
| `--physical` | Proxy lease: ask the backend for a physical device instead of a simulator or emulator; refused without such a backend |

Supported targets: [Uninstall an app](/docs/capabilities#apps-and-devices).

Exact behavior: `agent-device help uninstall`.

<!-- /generated -->

```bash
agent-device uninstall com.example.app --platform android
```

- `uninstall <app>` removes an installed app, for example to start a test without it. Device coverage matches `install`.
- A package name or bundle id that is not installed succeeds with `wasInstalled: false`. Another name that matches nothing fails with `APP_NOT_INSTALLED`.

## App install from source URL

<!-- generated:command install-from-source -->

Install app builds from URLs.

```bash
agent-device install-from-source <url>
```

| Option | What it does |
| --- | --- |
| `--header <name:value>` | install-from-source: repeatable HTTP header for URL downloads |
| `--retain-paths` | install-from-source: keep materialized artifact paths after install |
| `--retention-ms <ms>` | install-from-source: retain files for 1-2147483647 ms |

Supported targets: [Install from a source URL](/docs/capabilities#apps-and-devices).

Exact behavior: `agent-device help install-from-source`.

<!-- /generated -->

```bash
agent-device install-from-source https://example.com/builds/app.apk --platform android
agent-device install-from-source https://example.com/builds/app.aab --platform android
```

- `install-from-source <url>` installs an artifact that the daemon can reach at a URL. Use `install` or `reinstall` for local files. Device coverage matches `install`.
- A URL may point to an Android `.apk` or `.aab`, or to an archive with one `.apk`, `.aab`, `.ipa`, or iOS `.app`.
- Sensitive `--header` values are not forwarded to other origins.
- `--retain-paths` keeps the downloaded and extracted files for a while, so you can inspect them.
- For a network failure during the download, `--json` reports `COMMAND_FAILED` with the system code in `error.details.networkErrorCode` when available. A phase timeout reports `connect-timeout`, `header-timeout`, or `body-timeout` in the same field. A caller cancellation has its own error reason.
- Limits: at most five redirects, no HTTPS-to-HTTP downgrade, 2 GiB download, 4 GiB extracted, 100,000 entries, and three nested archive layers. Links and special archive entries are rejected. `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` are honored. A proxy URL may use the `http`, `https`, `socks5`, or `socks` scheme, with optional `user:password@` credentials. These match the Node.js client's `installFromSource()` checks.

### Install a GitHub Actions artifact

GitHub gives each artifact a signed download URL. The URL needs no credentials, so the device or remote daemon can fetch the build directly. The URL expires after about one minute, so get it right before the install:

```bash
url=$(curl -fsS -o /dev/null -w '%{redirect_url}' \
  -H "Authorization: Bearer $(gh auth token)" \
  https://api.github.com/repos/<owner>/<repo>/actions/artifacts/<artifact-id>/zip)
agent-device install-from-source "$url" --platform android
```

In a GitHub Actions job, use `${{ secrets.GITHUB_TOKEN }}` instead of `gh auth token`. The token stays on the machine that runs the command.

## App Group file pull (iOS)

<!-- generated:command pull -->

Pull a file from an iOS App Group container.

```bash
agent-device pull <remote-path> <local-path> --app-group <group-id> [--app <bundle-id>]
```

| Option | What it does |
| --- | --- |
| `--app <id-or-name>` | Target an app without opening it: doctor verifies an installed app by id or name; settings applies an app-scoped change (permission, iOS location) to a bundle id or package; pull requires it (or an active session app) for iOS App Group lookup and membership verification |
| `--app-group <group-id>` | iOS App Group container identifier for pull (for example group.com.example.shared) |

Supported targets: [App Group file pull (iOS)](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help pull`.

<!-- /generated -->

## Push notification simulation

<!-- generated:command push -->

Deliver a push notification payload.

```bash
agent-device push <bundleOrPackage> <payloadOrJson>
```

Supported targets: [Push notification simulation](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help push`.

<!-- /generated -->

```bash
agent-device push com.example.app ./payload.apns --platform ios
agent-device push com.example.app '{"aps":{"alert":"Welcome","badge":1}}' --platform ios
agent-device push com.example.app '{"action":"com.example.app.PUSH","extras":{"title":"Welcome","unread":3,"promo":true}}' --platform android
```

- `push` takes a payload file or inline JSON and delivers to the session device or the one named by `--platform`, `--device`, `--udid`, or `--serial`.
- iOS: simulator only, with an APNs-style JSON object payload.
- A daemon that serves the public remote surface accepts only an inline JSON object payload. It refuses payload file paths with reason `REMOTE_HOST_INPUT_DENIED`.
- Android: sends a broadcast with the payload `{"action":"<intent-action>","receiver":"<optional component>","extras":{...}}`. Extras may be strings, booleans, or numbers.

## Photo gallery

<!-- generated:command media -->

Add a photo or video to the device gallery.

```bash
agent-device media add <path>
```

Supported targets: [Add a photo or video to the gallery](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help media`.

<!-- /generated -->

```bash
agent-device media add ./receipt.jpg
agent-device media add ./avatar.png --platform ios
agent-device media add ./clip.mp4
```

- `media add` puts one local JPEG or PNG photo, or one MP4 or MOV video, in the gallery of an iPhone or iPad simulator, or of a phone, tablet, or emulator with Android 11 or newer. Then choose it in the photo picker of the app.
- The first bytes of the file decide what it is, not its name. A missing file, or a file that does not start as a JPEG, PNG, MP4, or MOV, fails with `INVALID_ARGS` before anything is sent. HEIC and AVIF photos and M4V and 3GP videos are refused. The command does not check that the file is complete.
- It never replaces a photo or video, so each run adds one more. On Android the name gets a random id, for example `receipt-3f0c5d1e-8b7a-4c2d-9e6f-1a2b3c4d5e6f.jpg`, and characters other than letters from A to Z, digits, `.`, `_`, and `-` are replaced. The extension follows the content of the file. `fileName` in the result gives the name. On a Limrun iOS simulator that name is a generated one, not the name of your file.
- On Android, the command succeeds only after the gallery reports a width and a height for the file. When the gallery reports none, the command removes the file again and fails with `media-photo-not-readable` or `media-video-not-readable`. A video with only sound has no width and height. When it cannot remove the file, `details.leftOnDevice` gives the path. On iOS, the command succeeds when `simctl addmedia` does, also for a video with only sound.
- The gallery sorts a photo or video by the date stored in it. Without one, it uses the date of the file, so an old file can be far down in the picker. A file sent to a remote daemon gets the date of the upload instead.
- An `.ad` recording keeps the path as you typed it. A relative path is resolved from the directory where you run `replay`, not from the script.
- With a remote daemon, the client uploads the file, as `install` does with an app. A step of a remote `batch` or `replay` cannot upload, so it refuses `media`.
- Android 10 and older fail with `media-android-version-unsupported`. When a second Android user is in the foreground, the command fails with `media-android-secondary-user`, because adb reaches only the gallery of the main user. Physical iPhones and iPads, Android TV, hosted provider devices other than Limrun, and every other platform refuse the command.

## App event triggers (app hook)

<!-- generated:command trigger-app-event -->

Invoke an app-defined automation event.

```bash
agent-device trigger-app-event <event> [payloadJson]
```

Supported targets: [App event triggers through the app hook](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help trigger-app-event`.

<!-- /generated -->

```bash
agent-device trigger-app-event screenshot_taken '{"source":"qa"}'
```

- `trigger-app-event` opens your app's deep-link hook with an app-defined event; it does not post OS-level notifications. `payloadJson` must be a JSON object.
- Needs an active session or a device selector (`--platform`, `--device`, `--udid`, `--serial`). On iOS physical devices, open the app in the session first.
- Set the URL template with `AGENT_DEVICE_APP_EVENT_URL_TEMPLATE`, or per platform with `AGENT_DEVICE_IOS_APP_EVENT_URL_TEMPLATE`, `AGENT_DEVICE_MACOS_APP_EVENT_URL_TEMPLATE`, or `AGENT_DEVICE_ANDROID_APP_EVENT_URL_TEMPLATE`. Placeholders are `{event}`, `{payload}`, and `{platform}`, for example `myapp://agent-device/event?name={event}&payload={payload}`.

## Settings helpers

<!-- generated:command settings -->

Change OS settings and app permissions.

```bash
agent-device settings <wifi|bluetooth|airplane|mobile-data|keep-awake|location|animations> <on|off> | settings location set <lat> <lon> | settings appearance <light|dark|toggle> | settings text-size [extra-small|small|medium|large|extra-large|extra-extra-large|extra-extra-extra-large|accessibility-medium|accessibility-large|accessibility-extra-large|accessibility-extra-extra-large|accessibility-extra-extra-extra-large] | settings dnd | settings timezone <iana-zone|reset> | settings locale <locale-id|reset> | settings <faceid|touchid> <match|nonmatch|enroll|unenroll> | settings fingerprint <match|nonmatch> | settings clear-app-state [app-id] | settings reset-keychain clear | settings permission <grant|deny|reset> <all|camera|microphone|contacts|contacts-limited|notifications|calendar|location|location-always|media-library|motion|reminders|siri> | settings permission <grant|deny|reset> photos [full|limited] | settings permission <grant|reset> <accessibility|screen-recording|input-monitoring> [--app <id-or-name>]
```

| Option | What it does |
| --- | --- |
| `--app <id-or-name>` | Target an app without opening it: doctor verifies an installed app by id or name; settings applies an app-scoped change (permission, iOS location) to a bundle id or package; pull requires it (or an active session app) for iOS App Group lookup and membership verification |

Supported targets: [System and app settings helpers](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help settings`.

<!-- /generated -->

```bash
agent-device settings wifi off
agent-device settings mobile-data off
agent-device settings location set 37.3349 -122.009
agent-device settings animations off
agent-device settings text-size accessibility-extra-large
agent-device settings locale en_IN
agent-device settings timezone Asia/Kolkata
agent-device settings appearance dark
agent-device settings faceid match
agent-device settings fingerprint nonmatch
agent-device settings clear-app-state com.example.app
agent-device settings permission grant photos limited
agent-device settings permission grant camera --app com.example.app
agent-device settings permission grant accessibility --platform macos
```


Use `settings` to set up device state before a flow, not to answer a dialog already on screen. `agent-device help settings` lists where each setting runs.

Platform support:

- iOS `settings` works on simulators and, on a USB-connected CoreDevice iPhone with Developer Mode enabled, on its Wi-Fi and Airplane Mode switches.
- macOS supports only `settings appearance` and `settings permission <grant|reset> <accessibility|screen-recording|input-monitoring>`.
- `settings location set <lat> <lon>` works on iOS simulators and Android emulators.
- A target that does not serve a setting refuses it with `UNSUPPORTED_OPERATION` before anything changes.

Device settings:

- `settings animations off` (Android) stabilizes runs with heavy animation. Turn animations back on afterwards.
- `settings bluetooth` and `settings mobile-data` are Android only and need adb. `settings bluetooth` needs Android 8.1 or newer, and `settings airplane` needs Android 11 or newer. Connectivity takes a moment to settle, so poll the app instead of asserting offline behavior at once.
- On a USB-connected iPhone managed by Xcode (CoreDevice) with Developer Mode enabled, `settings wifi off|on` and `settings airplane on|off` operate the switches in Settings. Add `--json` to see the previous and confirmed switch states. For an offline test, turn Airplane Mode on, then turn Wi-Fi off if it stayed on. Check the app's connectivity before exercising the offline behavior. Restore the original switches after the test. A session app in the foreground is brought back after the switch.
- On iOS simulators, `settings wifi` and `settings airplane` change only the status bar, and the output prints a warning that says so. The simulator keeps using the Mac's network, so these settings cannot test offline behavior.
- Pair `settings mobile-data on` with `settings wifi off` to move a session, such as a video stream, from Wi-Fi to cellular. On a multi-SIM device, or one without an active SIM, the command can fail even when the switch took effect.
- `settings text-size` without a category reads the current size. It works on iPhone and iPad simulators and on Android. A running app picks up a new size only after `open <app> --relaunch`.
- Android only. `settings dnd` reads Do Not Disturb (`off`, `priority`, `no-interruptions`, or `alarms`). Priority mode can allow banners. A missing or unrecognized `zen_mode` returns `mode: "unknown"` and `on: null`. `platformValue` preserves the reported value. This command cannot change DND.

Language and region:

- `settings locale <locale-id>` sets the language and region together on iPhone and iPad simulators and on Android devices and emulators, and takes `reset`. Each response reports the previous locale as `previousLocale`.
- A locale id is a language with an optional script and region, written with `-` or `_`, such as `en_IN`, `fr-CA`, or `zh-Hans-CN`. Extensions and variants are refused with `INVALID_ARGS` before anything changes.
- On iOS simulators, a running app keeps its old locale until `open <app> --relaunch`. `settings locale reset` removes the override, which leaves English with no region. The reported `previousLocale` is a value `settings locale` accepts, and `previousLanguages` lists every preferred language.
- On Android devices and emulators, running apps take the new locale at once. Android before 8.0 refuses with `locale-api-level-unsupported`. `settings locale reset` applies `ro.product.locale`, the locale the system image boots with.

Time zone:

- `settings timezone <iana-zone>` sets the time zone on iPhone and iPad simulators and on Android devices and emulators, and takes `reset`. Each response reports the previous time zone as `previousTimeZone`.
- Pass an IANA time zone name such as `Asia/Kolkata` or `America/New_York`; offsets and unknown names are refused with `INVALID_ARGS` before anything changes.
- On iOS simulators, `settings timezone` sets `TZ` in simulator `launchd`: it applies only to apps launched afterwards (run `open <app> --relaunch` for a running app), is lost when the simulator reboots, and leaves the status bar on the Mac's time. A zone missing from the Mac's time zone database, which simulator apps read, fails with `time-zone-unknown-to-simulator` before anything changes. `settings timezone reset` gives newly launched apps the Mac's time zone again.
- On Android devices and emulators, running apps and the status bar take the new time zone at once. `settings timezone` turns automatic time zone off and verifies `persist.sys.timezone` (failing with `time-zone-not-applied` if the device kept another zone; any failure puts the previous automatic time zone setting back). `settings timezone reset` turns automatic time zone back on and reports `timeZone: null`, because the device applies the network zone a moment later.

Biometrics:

- `faceid` and `touchid` work on iPhone and iPad simulators. `fingerprint` works on Android emulators and on devices that have `cmd fingerprint`.
- `match` and `nonmatch` simulate a valid or invalid scan. `enroll` and `unenroll` change enrollment.

App state:

- `settings clear-app-state [app-id]` clears the data of the session app or the named app. It is unsupported on iOS physical devices and macOS.
- It does not touch the keychain, so keychain-backed logins survive. `settings reset-keychain clear` resets the iOS simulator keychain for **every** app on that simulator; pair it with `clear-app-state` for a fresh-install reset.
- A built-in app with no data container, such as `com.apple.Preferences`, refuses with `app-no-data-container`. Erase or recreate the simulator to reset it.

Permissions:

- On iOS and Android, `permission` applies to the session app. Pass `--app <bundle-id, package, or name>` to target an installed app without opening it, for example to grant a permission before first launch. `--app` counts only on the command line; `AGENT_DEVICE_TARGET_APP` never retargets a settings change.
- Refusals change nothing: `app_not_installed` (install the app or fix the id), `session_app_required` (run `open <app>` or name the app), `setting_app_not_package` (an Android intent alias such as `settings` is not a package), and `setting_app_not_consumed` (a device-wide setting such as `location set`, `mobile-data`, `bluetooth`, `locale`, or `timezone` takes no app).
- On iOS simulators, targeting `notifications` with `grant`, `deny`, or `reset` returns `ios-notification-permission-unsupported`. Use `alert accept` or `alert dismiss` to answer the notification prompt.
- On iOS simulators, the simulator decides which other permissions it can change and refuses the rest. `grant all` skips a refused service with a warning.
- On Android, a permission group applies only the permissions the app declares. `full|limited` applies only to iOS `photos`.
- Android kills a running app when you revoke one of its granted permissions. After `deny` or `reset`, run `open <app> --relaunch` when the warning says so.
- On macOS, `grant` opens System Settings when access needs your approval; it never grants silently. `deny` is unsupported.

## App state and app lists

<!-- generated:command appstate -->

Show the foreground app and activity.

```bash
agent-device appstate
```

Supported targets: [Foreground app state](/docs/capabilities#apps-and-devices).

Exact behavior: `agent-device help appstate`.

<!-- /generated -->

<!-- generated:command apps -->

List installed apps or deferred provider app assets.

```bash
agent-device apps [--all]
```

| Option | What it does |
| --- | --- |
| `--all` | Apps: include system/OEM apps |

Supported targets: [Installed app list](/docs/capabilities#apps-and-devices).

Exact behavior: `agent-device help apps`.

<!-- /generated -->

```bash
agent-device appstate
agent-device apps --platform ios
agent-device apps --platform ios --all
agent-device apps --platform android
agent-device apps --platform android --all
```

- Android and HarmonyOS `appstate` report the live foreground package and activity.
- iOS and macOS `appstate` need a session and report that session's app. On iOS, a live runner adds the app's `state`, such as `runningBackground` after `home`. `appstate` never starts a runner. It does not report which other app took the screen. A command that had to bring the app back reports a [`targetActivation` disclosure](#foreground-repairs-on-ios).

## Foreground repairs on iOS

An iOS session is bound to one app, but a deep link or a system sheet can hand the screen to another app. The next command brings the session app back so it can answer, and reports that repair:

```bash
agent-device open com.example.app --platform ios
agent-device screenshot --platform ios            # Safari screen
agent-device snapshot -i --platform ios           # answers with the app's tree
```

The `snapshot` response carries `targetActivation` and a warning:

```json
{
  "targetActivation": {
    "reason": "bundle_changed",
    "priorState": "runningBackground",
    "otherActiveApplicationPid": 4562
  }
}
```

- Anything captured earlier in the session described the other app. Capture again, or drive the other app in its own session.
- **Silence is not proof.** A coordinate `press`, a `press @ref`, or a `wait <text>` that passes at once can bring the app back without saying so. When it matters, run `snapshot -i` and read its disclosure.
- A coordinate `press` on a system surface, such as a notification banner or Control Center, runs in place and does not bring the app back.
- No read starts a stopped app, because a launch could drop a URL waiting behind an "Open in …?" prompt. Reads fail with `APP_NOT_RUNNING` instead. Read the prompt's buttons with `alert get`, then answer it with `alert accept --label "<open button>"`, or relaunch with `open`.

## Clipboard

<!-- generated:command clipboard -->

Read or write device clipboard text.

```bash
agent-device clipboard read | clipboard write <text>
```

Supported targets: [Clipboard read and write](/docs/capabilities#system-and-hardware).

Exact behavior: `agent-device help clipboard`.

<!-- /generated -->

```bash
agent-device clipboard write ""   # clear clipboard
```

Things to know:

- Treat `clipboard read` output as sensitive. It can contain copied secrets.
- The command works without a session when you pass a device selector (`--platform`, `--device`, `--udid`, `--serial`).
- iOS physical devices return `UNSUPPORTED_OPERATION` for both halves.
- Android reads require the current daemon to have activated a read-capable test IME. A read checks the current input method before asking the helper. Writes require a working `cmd clipboard` shell command. Android 16 lacks this command. See [Known limitations](/docs/known-limitations#android-clipboard-read-runs-through-the-test-ime).
- The read and write halves ride independent routes, so `capabilities` reports them separately: when `clipboard` is listed, `clipboardActions: { read, write }` names which halves that target admits, and only an admitted half runs — a write-only target refuses `clipboard read` with `android_clipboard_read_route_unavailable`.
- Android returns the first text item. An empty text item returns `text: ""`. The helper establishes the clipboard read route first (the selected IME, lock state, and the READ_CLIPBOARD app-op) and revalidates it after a negative answer, because Android answers a denied read with the same false/null pair an empty clipboard produces and the device can lock between the two; it reports an empty clipboard only when the route held before and after and its presence check and read-back agree. When access is denied or stays indeterminate — a locked device, a denied app-op, a thrown framework access, a missing service, an unknown input method — the read fails closed with `android_clipboard_read_denied`, never with empty text. A clip with no text item fails with `android_clipboard_read_no_text`. A broadcast that fails at the adb transport fails with `android_clipboard_read_transport_failed`. If the keyboard changes before or during the read, the read fails with `android_clipboard_read_route_unavailable`. If the active keyboard check fails, check the adb connection and retry. See [Error reasons](/docs/error-reasons).

## Keyboard

<!-- generated:command keyboard -->

Inspect, press, or dismiss the device keyboard.

```bash
agent-device keyboard [status|get|dismiss|enter|return] | keyboard press <key> [--modifiers <command,shift,control,option>]
```

| Option | What it does |
| --- | --- |
| `--modifiers <command,shift,control,option>` | Keyboard press: comma-separated modifiers to hold while pressing the key |

Supported targets: [Keyboard dismiss, enter, status, and shortcuts](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help keyboard`.

<!-- /generated -->

Things to know:

- `keyboard press <key>` sends one hardware key to the open app on an iPhone or iPad that uses the native runner. Open the app before you press the key. Use one printable ASCII character or a named key such as `escape` or `tab`. For `keyboard_press_app_session_required`, open an app in the same session. For `keyboard_press_app_unavailable`, check for a system prompt with `alert get` and bring the app to the foreground. If you receive `keyboard_press_unverified`, check the app before you retry.
- `keyboard status` reports whether the software keyboard is visible and, when it can tell, the Return key's action as `returnKey`.
- `keyboard enter` sends Return to the focused input, so focus the intended field first. The app decides what Return does. If it returns `keyboard_return_unavailable`, check the screen before you retry, because Return may have reached the app.
- On iOS, `keyboard dismiss` does not close a visible keyboard: it returns `keyboard_dismiss_unavailable` and presses nothing. Press the visible Hide Keyboard key or the app control that ends editing. Text snapshots collapse keyboard keys; `snapshot --json` lists them. If the app supports interactive dismissal, drag down inside the scrollable content with `gesture pan x y 0 dy durationMs` and a positive `dy`.
- On Android, `keyboard dismiss` returns `keyboard_dismiss_unavailable` when the keyboard stays up.

```bash
agent-device keyboard press f --modifiers command
agent-device keyboard press z --modifiers command,shift
agent-device keyboard press escape
agent-device keyboard press tab
```

## VoiceOver

<!-- generated:command voiceover -->

Read VoiceOver state and speech.

```bash
agent-device voiceover
```

Supported targets: [VoiceOver status and speech](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help voiceover`.

<!-- /generated -->

Open the app full screen on iOS or iPadOS 27 or later. Use an Apple runner built with Swift 6.4 or later. Keep the same session for each command.

Run `agent-device voiceover --json` to read `data.enabled` and, when available, `data.speech`. If VoiceOver is off, turn it on in Settings > Accessibility > VoiceOver. Return to the app and confirm that `enabled` is true before sending a shortcut. Use Control and Option as the VoiceOver modifier.

For example, move from the end of one page to the start of the next.

```bash
agent-device keyboard press right --modifiers control,option
agent-device voiceover --json
# If speech still says "End of page one", read again without sending another key.
agent-device voiceover --json
```

Speech is the latest device utterance. It can lag behind focus or predate the current screen. Compare it with the expected label. To move back, run `agent-device keyboard press left --modifiers control,option` and read again.

On a physical iPhone or iPad only, run `agent-device keyboard press space --modifiers control,option` to activate the focused element. Verify the result in the app. The keyboard command does not check whether VoiceOver is enabled.

If the read returns `voiceover_app_not_foreground`, check for a blocking system prompt with `agent-device alert get` and bring the session app to full screen. When the test ends, run `agent-device close` and restore the original VoiceOver setting if you changed it.

## Performance diagnostics

<!-- generated:command perf -->

Check frames, memory, or native profiles.

```bash
agent-device perf frames --json
agent-device perf memory sample --json
agent-device perf memory snapshot [--kind android-hprof|memgraph|memory-report] [--out <path>]
agent-device perf cpu profile start --kind xctrace [--template <name>] --out <profile.trace>
agent-device perf cpu profile start --kind simpleperf --out <cpu.perf.data>
agent-device perf cpu profile stop [--kind xctrace|simpleperf] [--out <path>]
agent-device perf cpu profile report [--kind xctrace|simpleperf] [--template <name>] [--out <report.json>]
agent-device perf trace start --kind xctrace [--template <name>] --out <path>
agent-device perf trace start --kind perfetto [--out <path>]
agent-device perf trace stop [--kind xctrace|perfetto] [--out <path>]
```

**`perf frames`**

Reads no options.

**`perf memory sample`**

Reads no options.

**`perf memory snapshot`**

| Option | What it does |
| --- | --- |
| `--kind <kind>` | Kind selector for commands that support it, such as metro prepare or perf artifact collectors |
| `--out <path>` | Output path |

**`perf cpu profile start`**

| Option | What it does |
| --- | --- |
| `--kind <kind>` | Kind selector for commands that support it, such as metro prepare or perf artifact collectors |
| `--template <name>` | Perf xctrace template name, for example Time Profiler |
| `--out <path>` | Output path |

**`perf cpu profile stop`**

| Option | What it does |
| --- | --- |
| `--kind <kind>` | Kind selector for commands that support it, such as metro prepare or perf artifact collectors |
| `--out <path>` | Output path |

**`perf cpu profile report`**

| Option | What it does |
| --- | --- |
| `--kind <kind>` | Kind selector for commands that support it, such as metro prepare or perf artifact collectors |
| `--template <name>` | Perf xctrace template name, for example Time Profiler |
| `--out <path>` | Output path |

**`perf trace start`**

| Option | What it does |
| --- | --- |
| `--kind <kind>` | Kind selector for commands that support it, such as metro prepare or perf artifact collectors |
| `--template <name>` | Perf xctrace template name, for example Time Profiler |
| `--out <path>` | Output path |

**`perf trace stop`**

| Option | What it does |
| --- | --- |
| `--kind <kind>` | Kind selector for commands that support it, such as metro prepare or perf artifact collectors |
| `--out <path>` | Output path |

Supported targets: [Performance samples (frames, memory, CPU profiles)](/docs/capabilities#evidence-and-diagnostics).

Exact behavior: `agent-device help perf`.

<!-- /generated -->

<!-- generated:command cdp -->

Inspect CDP targets, JS heap, and leaks.

```bash
agent-device cdp [...args]
```

Exact behavior: `agent-device help cdp`.

<!-- /generated -->

```bash
agent-device perf memory snapshot --kind android-hprof --out app.hprof
agent-device perf memory snapshot --kind memgraph --out app.memgraph
agent-device cdp target list --url http://127.0.0.1:8081
agent-device cdp memory usage sample --label baseline --gc
agent-device cdp memory snapshot capture --name baseline --gc
agent-device perf cpu profile start --kind xctrace --template "Time Profiler" --out app.trace
agent-device perf cpu profile stop --kind xctrace --out app.trace
agent-device perf cpu profile report --kind xctrace --out app-profile.json
agent-device perf trace start --kind xctrace --template "Animation Hitches" --out hitches.trace
agent-device perf trace stop --kind xctrace --out hitches.trace
```

- Name one area: `frames`, `memory`, `cpu`, or `trace`. Perf commands need an app session; run `open <app>` first.
- `perf frames` returns frame health, such as `droppedFramePercent`. `perf memory sample` returns a compact memory sample. `perf memory snapshot`, `perf cpu profile`, and `perf trace` write artifacts and return their paths.
- `cdp` samples the React Native JavaScript heap through Metro; see [Debugging and profiling](/docs/debugging-profiling#react-native-js-memory-through-cdp).
- App startup duration is in the `startup` result of `open`.
- Platform limits that decide which command to use:
  - `perf frames`: Android, and connected iOS devices. iOS simulators and macOS report it unavailable.
  - `perf memory snapshot --kind android-hprof`: Android, for a debuggable or profileable process. `--kind memgraph`: local iOS simulators and macOS. `--kind memory-report`: Limrun iOS.
  - `--kind xctrace`: iOS simulators, connected iOS devices, and macOS. It does not profile Android; use `--kind simpleperf` or `--kind perfetto` there. All three need the app running.
  - HarmonyOS is memory-only.

For the measurement workflow and output examples, see [Performance snapshots](/docs/debugging-profiling#performance-snapshots).

## React Native components

<!-- generated:command react-devtools -->

React Native components, props/state/hooks, and render profiling.

```bash
agent-device react-devtools tree [@ref|Name]|find <Name>|inspect <@ref|Name>|errors|profile start|stop|report [Component]|commit [N]
```

Exact behavior: `agent-device help react-devtools`.

<!-- /generated -->

```bash
agent-device react-devtools tree [@ref|Name] [--depth 8] [--limit 60]
agent-device react-devtools find <Name> [--exact] [--limit 20]
agent-device react-devtools inspect <@ref|Name>
agent-device react-devtools errors [--limit 10]
```

- `tree` prints the mounted component tree with `@c` refs. Pass a ref or a unique name to print one branch.
- `find` lists components whose name contains the text. `inspect` prints a component's owners, props, state, hooks, and logged errors.
- `errors` lists the components that logged console errors or warnings while rendering. On React Native 0.74 and 0.76, the list can be incomplete.
- An open React DevTools window owns the component tree, so `tree`, `find`, and `errors` fail with `tree-unavailable` until you close it and the app reloads.

## React Native performance profiling

```bash
agent-device react-devtools profile start
agent-device react-devtools profile stop
agent-device react-devtools profile stop --limit 10
agent-device react-devtools profile report
agent-device react-devtools profile report <Component>
agent-device react-devtools profile commit
agent-device react-devtools profile commit <N>
```


- `profile start` records React renders. `profile stop` ends the recording, prints the slowest commits and up to five findings, and saves the recording for `report` and `commit`.
- `profile report` lists components by self time with why they rendered. `profile commit <N>` shows what rendered in one commit.
- Profiling connects through the app's Metro dev server and needs no setup. It works with development builds of React Native 0.74 and later on Android emulators, iOS simulators, `agent-device proxy` connections, and remote bridge sessions. On a remote bridge, it needs the Metro server next to the agent, from `metro prepare` or `--metro-host`/`--metro-port`.
- When several apps or devices share one dev server, pick one with `--app <bundle-id>` or `--metro-device <name>`.
- See [Debugging and profiling](/docs/debugging-profiling#react-native-performance-profiling) for the findings and the workflow.

## React Native overlays

<!-- generated:command react-native -->

Run React Native automation helpers.

```bash
agent-device react-native dismiss-overlay
```

Supported targets: [React Native overlay dismissal](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help react-native`.

<!-- /generated -->

```bash
agent-device react-native dismiss-overlay --platform android
```

- `react-native dismiss-overlay` clears a development overlay (redbox/LogBox error or collapsed warning banner) that blocks interaction, and is a no-op when none is present. It works on iOS simulators/devices and Android emulators/devices.

## Multiple React Native worktrees

You can reuse one installed iOS simulator debug build across local worktrees when its native binary is compatible with both JavaScript trees. Run one Metro server per worktree on its own port, then open the app on different simulators with explicit Metro hints:

```bash
# Worktree A terminal
yarn expo start --dev-client --port 8081 --host localhost

# Worktree B terminal
yarn expo start --dev-client --port 8082 --host localhost

agent-device open "React Navigation Example" --platform ios --device "iPhone 17" --session rn-a --metro-host 127.0.0.1 --metro-port 8081 --relaunch
agent-device open "React Navigation Example" --platform ios --device "iPhone 17 Pro" --session rn-b --metro-host 127.0.0.1 --metro-port 8082 --relaunch
```

- Use a different simulator and session per worktree; one simulator cannot run two copies of the same bundle id.
- `open` points the app at the Metro server you name, including an Expo dev client that registers a single `exp+<slug>` scheme. A dev build that boots straight into its embedded bundle still needs a native rebuild.
- Each session remembers its dev server for a flagless `metro reload --session <name>`; see [Metro reload](#metro-reload).
- Rebuild and reinstall when native code, native dependencies, bundle identifiers, entitlements, or generated native project files change.
- Close every session when done:

```bash
agent-device close --platform ios --session rn-a
agent-device close --platform ios --session rn-b
```

## Metro reload

<!-- generated:command metro -->

Prepare the dev server or reload apps.

```bash
agent-device metro prepare (--public-base-url <url> | --proxy-base-url <url>) [--project-root <path>] [--port <port>] [--kind auto|react-native|expo|repack]
agent-device metro reload [--metro-host <host>] [--metro-port <port>] [--bundle-url <url>]
```

**`metro prepare`**

| Option | What it does |
| --- | --- |
| `--project-root <path>` | metro prepare: React Native project root (default: cwd) |
| `--kind <kind>` | Kind selector for commands that support it, such as metro prepare or perf artifact collectors |
| `--public-base-url <url>` | metro prepare: public base URL used for direct dev-server bundle hints |
| `--proxy-base-url <url>` | metro prepare: optional bridge origin for remote dev-server access |
| `--bearer-token <token>` | metro prepare: host bridge bearer token (or AGENT_DEVICE_METRO_BEARER_TOKEN; falls back to AGENT_DEVICE_DAEMON_AUTH_TOKEN) |
| `--port <port>` | metro prepare: local dev-server port (default: 8081) |
| `--listen-host <host>` | metro prepare: host dev server listens on (default: 0.0.0.0) |
| `--status-host <host>` | metro prepare: host used for local dev-server /status polling (default: 127.0.0.1) |
| `--startup-timeout-ms <ms>` | metro prepare: timeout while waiting for the dev server to become ready |
| `--probe-timeout-ms <ms>` | metro prepare: timeout for /status and proxy bridge calls; metro reload: timeout for the reload request |
| `--runtime-file <path>` | metro prepare: optional file path to persist the JSON result |
| `--no-reuse-existing` | metro prepare: always start a fresh Metro process |
| `--no-install-deps` | metro prepare: skip package-manager install when node_modules is missing |

**`metro reload`**

| Option | What it does |
| --- | --- |
| `--metro-host <host>` | Session-scoped Metro/debug host hint |
| `--metro-port <port>` | Metro port. On open with a local daemon, a port alone verifies this project and forwards localhost on Android ADB and Limrun iOS until close or disconnect |
| `--probe-timeout-ms <ms>` | metro prepare: timeout for /status and proxy bridge calls; metro reload: timeout for the reload request |
| `--bundle-url <url>` | Session-scoped bundle URL hint |

Exact behavior: `agent-device help metro`.

<!-- /generated -->

```bash
agent-device metro reload
agent-device metro reload --metro-host localhost --metro-port 8081
agent-device metro reload --bundle-url "http://localhost:8081/index.bundle?platform=ios"
```

- `metro reload` asks connected React Native dev builds to reload JavaScript without restarting the native process, like pressing `r` in the Metro terminal. If Metro answers that no app is connected, it fails with `details.reason: 'metro_no_app_connected'` and reloads nothing. Open the app again with `--relaunch` and the same options you opened it with, such as `--session` and `--metro-port`.
- Before publishing a public or proxy address, `metro prepare` checks that the server reports a running packager and a project root matching `--project-root` (defaulting to the current directory), its parent or a child. For a local server on Android ADB or Limrun iOS, use `open <app> --metro-port 8085`.
- Without flags, it reloads the dev server the session bound through `metro prepare` or `open`'s Metro hints. When no session bound one, and the daemon that answered `open` reported the session's device as one of its own local devices, it next uses the dev-server address the app itself stored (an iOS simulator only) when a dev server there serves this project, then a local dev server whose reported project root is this directory or a parent or child of it. Run it from the project's own directory, or pass `--metro-port`, because a local search matches the working directory. If neither local lookup resolves, it fails with `details.reason: 'metro_dev_server_unresolved'`; a provider device, a device inherited from an earlier request, or an app-less session retains the existing `localhost:8081` default. A reused session name never reloads a previous project's server.
- Use `open <app> --relaunch` instead when the app is not connected to Metro, the reload fails, or the native process must restart. See `agent-device help metro` for the binding rules.

## Media and logs

<!-- generated:command screenshot -->

Capture a screenshot.

```bash
agent-device screenshot [path] [--out <path>] [--overlay-refs] [--crop-on <selector-expression>] [--pixel-density <n>] [--screen-mask <black>] [--fullscreen, --full, -f] [--scale <0.01-1>] [--no-stabilize] [--normalize-status-bar] [--capture-backend runner]
```

| Option | What it does |
| --- | --- |
| `--overlay-refs` | Screenshot: draw current snapshot refs and target rectangles onto the saved PNG; diff screenshot: also write a separate current-screen overlay guide |
| `--crop-on <selector-expression>` | Screenshot: crop the capture to the frame of the selector resolved on the same screen |
| `--pixel-density <n>` | Screenshot: output PNG pixel density in pixels per logical point; iOS-family simulators only, other targets refuse it |
| `--screen-mask <black>` | Screenshot or live screenshot diff: fill the iOS simulator screen outline with black; requires simctl capture |
| `--fullscreen, --full, -f` | Screenshot: on web capture the full page; on macOS app sessions capture the full desktop instead of the app window |
| `--scale <0.01-1>` | Screenshot: resize both dimensions by this factor (or use AGENT_DEVICE_SCREENSHOT_SCALE) |
| `--no-stabilize` | Screenshot: capture immediately without Android status-bar stabilization (the default) |
| `--normalize-status-bar` | Screenshot: temporarily normalize iOS simulator or ADB-backed Android status-bar chrome for deterministic screenshot diffs; ADB-backed Android waits for transient UI to fade |
| `--capture-backend runner` | Use XCTest on local Apple targets to leave out the simulator-drawn Dynamic Island. Unavailable for provider sessions, helper-captured macOS surfaces and requests with --pixel-density, --screen-mask or --normalize-status-bar |

Also accepts: [common options](#common-options): `--out <path>`.

Supported targets: [Screenshots](/docs/capabilities#inspect-and-verify-the-ui).

Exact behavior: `agent-device help screenshot`.

<!-- /generated -->

<!-- generated:command viewport -->

Resize the active web viewport for the current session.

```bash
agent-device viewport <width> <height>
```

Supported targets: [Hover and viewport size](/docs/capabilities#interact-with-the-app).

Exact behavior: `agent-device help viewport`.

<!-- /generated -->

```bash
agent-device screenshot                 # Auto filename
agent-device screenshot page.png --scale 0.3
agent-device screenshot page.png --overlay-refs
agent-device screenshot page.png --crop-on 'label="Save"'
agent-device screenshot baseline.png --screen-mask black --normalize-status-bar
agent-device viewport 1280 900 --platform web   # For fixed-layout or 100vh apps
agent-device diff screenshot --baseline baseline.png --out diff.png
agent-device diff screenshot --baseline baseline.png current.png --out diff.png
agent-device record start session.mp4 --scope device
agent-device record stop
```

**Screenshots**

- Set `AGENT_DEVICE_SCREENSHOT_SCALE=0.3` or `screenshotScale` in config to save tokens by default; `--scale` overrides it. Leave it unset or pass `--scale 1` for pixel-diff baselines. `--max-size` is refused; use `--scale`.
- ADB-backed Android screenshots capture at once. Use `--normalize-status-bar` for repeatable status-bar chrome and to wait for transient UI to fade.
- `--overlay-refs` takes a new snapshot and draws refs on the image. The numbers identify elements in that image. Run `snapshot -i` to get current refs before pressing by ref. With `--json`, each ref also has a screenshot-space `center` for a `press <x> <y>` fallback. At small scales, labels can become unreadable.
- `--crop-on` works on iOS simulators, Android emulators, physical iPhones in portrait, and the Tizen and webOS TV plugins. It needs exactly one framed node, and the crop is re-encoded, so do not byte-compare it with an older crop.
- On macOS, `--fullscreen` applies only to app sessions. Other surfaces always capture the main display.
- On iOS simulators, check `simulatorCaptureSource` in the JSON result. A live `display` capture includes the visible Dynamic Island. If the display is unavailable, `simctl` can omit the idle island. Use `--capture-backend runner` (`xctest`) to leave the island out.
- For repeatable iOS simulator comparisons, use `--normalize-status-bar` when you save the baseline. Live screenshot diffs normalize the status bar by default.
- `--screen-mask black` blacks out the screen's rounded corners on handheld iOS simulators. It does not redact app content.
- The result can report `displayRotation`. The saved image is always upright.

**Screenshot diffs**

<!-- generated:command diff -->

Diff snapshot or screenshot.

```bash
agent-device diff snapshot [-i] [-d <depth>] [-s <scope>] [--raw] | diff screenshot --baseline <path> [current.png] [--out <diff.png>] [--threshold <0-1>] [--overlay-refs] [--screen-mask <black>]
```

**`diff snapshot`**

| Option | What it does |
| --- | --- |
| `-i` | Snapshot: interactive elements only |
| `--depth, -d <depth>` | Snapshot: limit snapshot depth |
| `--scope, -s <scope>` | Snapshot: scope snapshot to label/identifier |
| `--raw` | Snapshot: raw node output |

**`diff screenshot`**

| Option | What it does |
| --- | --- |
| `--out <path>` | Output path |
| `--overlay-refs` | Screenshot: draw current snapshot refs and target rectangles onto the saved PNG; diff screenshot: also write a separate current-screen overlay guide |
| `--screen-mask <black>` | Screenshot or live screenshot diff: fill the iOS simulator screen outline with black; requires simctl capture |
| `--baseline, -b <path>` | Baseline image for diff screenshot. Omit current.png for a live capture. An empty current path is invalid. |
| `--threshold <0-1>` | Diff screenshot: color distance threshold (default 0.1) |

Supported targets: [Accessibility snapshot, snapshot diff, and audit](/docs/capabilities#inspect-and-verify-the-ui).

Exact behavior: `agent-device help diff`.

<!-- /generated -->

- `diff screenshot` compares a live capture, or a saved `current.png` with no session, against `--baseline`. It ranks changed regions; `--out` writes a diff PNG with changed pixels tinted red. It reads no text, so look at the images yourself for a qualitative review.
- Choose an `--out` file distinct from both input images. With `--overlay-refs`, `--out diff.png` also reserves `diff.current-overlay.png`. Reusing an input for either output returns `INVALID_ARGS`, even when the images match.
- Keep `--threshold` above `0` when either input is JPEG.
- An image of another size is scaled to the baseline width. Extra or missing rows at the bottom count as differences, and system bars are not cropped.
- `--overlay-refs` also lists the refs under changed regions. It needs a live capture.
- Live iOS simulator diffs normalize status-bar chrome. Pass `--screen-mask black` to match a baseline captured with `screenshot --screen-mask black`.

**Recordings**

<!-- generated:command record -->

Start or stop screen recording.

```bash
agent-device record start [path] [--scope <app|device|system>] [--fps <n>] [--quality <medium|high>] [--hide-touches] | record stop [path] [--hide-touches] | record contact-sheet <video.mp4> [--out <sheet.png>]
```

**`record start`**

| Option | What it does |
| --- | --- |
| `--fps <n>` | Record: target frames per second (iOS physical device runner); also lowers the touch-overlay rate, which never exceeds 30 |
| `--quality <medium\|high>` | Record: output quality preset; Android maps this to screenrecord bitrate, Limrun sessions map medium to recorder quality 5 and high to 8; Apple export always preserves the captured resolution, so it has no effect there. Legacy numeric values 5-7 map to medium; 8-10 map to high |
| `--hide-touches` | Record, test --record-video: skip touch-overlay post-processing for faster raw videos; on record stop it skips the overlay for that recording only |
| `--scope <app\|device\|system>` | Record: app requires an active app session; device/system records the whole screen |

**`record stop`**

| Option | What it does |
| --- | --- |
| `--hide-touches` | Record, test --record-video: skip touch-overlay post-processing for faster raw videos; on record stop it skips the overlay for that recording only |

**`record contact-sheet`**

| Option | What it does |
| --- | --- |
| `--out <path>` | Output path |

Supported targets: [Screen recording](/docs/capabilities#evidence-and-diagnostics).

Exact behavior: `agent-device help record`.

<!-- /generated -->

- `record start` defaults to app scope, which needs an active app session from `open <app>`; the backend decides what is captured. A local iOS simulator recording always captures the whole display, even at app scope. Use `--scope device` or `--scope system` for whole-screen capture (several apps, settings, the home screen) where the backend supports it.
- On physical iOS devices, a recording is a series of runner screenshots: no audio, about 15 FPS by default, and dropped frames are expected.
- Burned-in touch overlays export only on macOS hosts. Elsewhere, or when the export takes too long, `record stop` returns the raw video with `overlayWarning`.
- A video with burned-in touches can have a variable frame rate. While the screen is still and no touch is drawn, it holds one frame instead of repeating it. Duration and event times stay the same. A tool that needs a constant frame rate must convert the video first.
- `record stop` writes `startedAt` (ISO-8601 UTC, matching `generatedAt`) into `<video>.gesture-telemetry.json`. Subtract `startedAt` from a timestamp of `logs mark`, a session event, or a replay step to find the approximate position in the video; on an iOS simulator, the event appears about a second later in the video.
- Android splits long recordings into MP4 chunks. A clip can end early when the screen stops changing; `capturedDurationMs` and a warning report how much the video covers.
- If one of several Android chunks is empty, missing or lacks an MP4 index, `record stop` exports the playable chunks in order. The warning names each lost device file. The first surviving chunk takes the requested output path, including on a remote client. A failed transfer or an inconclusive check keeps the recording for another `record stop`.
- If an Android encoder refuses the native screen size, `record start` retries once at a reduced size: the same aspect ratio, with the longer side at most 1280.
- `android_screenrecord_startup_failed` means the device refused to record, also at the reduced size when its encoder was the cause, and `details.stderr` holds the device's message. agent-device has no other Android recording backend.
- Limrun sessions always record the whole screen.
- `apple_simulator_recording_busy` means another recording holds the simulator. Run `record stop` in the session that owns it.
- `record stop` is safe to repeat. If it returns `video_validator_compile_timeout`, or the request ends during export, run `record stop` again; the recording is kept. `video_validator_unavailable` names a host failure to repair before you retry.
- On HarmonyOS, if the export goes missing or becomes unreadable while cleanup is pending, retry `record stop` in the same session to recover it from the device. If stop reports `manual-recovery-required`, recover the recording before retrying.
- If an Android device reboot ended a recording before it held any video, `record stop` can succeed without a video. That needs a new boot with the recorder gone, a single-chunk recording whose file is empty, absent, or without a video container, and nothing exported yet. It returns `reason: boot-ended`, `artifactStatus: unavailable`, and a warning, and a repeated `record stop` returns the same result while that recording remains the current one in its session. After the daemon restarted, a stop that finds the file already absent refuses with `transport-not-reattachable` and keeps the recording: follow the hint in that error. Only when the hint says nothing more can be recovered, run `close` for that session if this daemon still holds it, then `record start --scope device` on the device from another session to discard the recording. In every other case, including a chunked recording, a failed stop keeps the recording for a retry. Start a new recording if you still need video.
- `record start --scope device` without a session creates one, and `record stop` ends it, unless something else started using the session meanwhile.
- On a remote daemon, if a leased session ends while a recording runs (lease expiry, release, or `close`), the daemon finishes the recording. It keeps the video and telemetry downloadable with the ended lease's id: `GET /artifacts` lists them with `sessionName`, and `GET /artifacts/<id>` downloads them, when the request sends the `x-agent-device-lease-id` header. After `close`, `agent-device artifacts` on the same connection sends that id for you. Each file is deleted after its download, or after 15 minutes.
- `record contact-sheet` turns an exported MP4 into one PNG grid of the frames where the screen changed, each labeled with its time. It needs no session and runs on macOS hosts only. A short-lived screen between samples can be missing.

**Session app logs:** See [Debugging and profiling](/docs/debugging-profiling#logs) for the clean-repro and grep workflow.

<!-- generated:command logs -->

Manage session app logs.

```bash
agent-device logs path | logs start | logs stop | logs clear [--restart] | logs doctor | logs mark [message...] | logs read [limit] [cursor]
```

**`logs path`**

Reads no options.

**`logs start`**

Reads no options.

**`logs stop`**

Reads no options.

**`logs clear`**

| Option | What it does |
| --- | --- |
| `--restart` | logs clear: stop active stream, clear logs, then start streaming again |

**`logs doctor`**

Reads no options.

**`logs mark`**

Reads no options.

**`logs read`**

Reads no options.

Supported targets: [App logs](/docs/capabilities#evidence-and-diagnostics).

Exact behavior: `agent-device help logs`.

<!-- /generated -->

<!-- generated:command events -->

Read session event timeline.

```bash
agent-device events [limit] [cursor]
```

Exact behavior: `agent-device help events`.

<!-- /generated -->

<!-- generated:command network -->

Inspect HTTP(S) traffic from session logs.

```bash
agent-device network dump [limit] [summary|headers|body|all] [--include summary|headers|body|all] | network log [limit] [summary|headers|body|all] [--include summary|headers|body|all]
```

| Option | What it does |
| --- | --- |
| `--include summary\|headers\|body\|all` | Network: include headers, bodies, or both in output |

Supported targets: [HTTP(S) request inspection](/docs/capabilities#evidence-and-diagnostics).

Exact behavior: `agent-device help network`.

<!-- /generated -->

```bash
agent-device logs path                  # Print this session's app.log path on the daemon's machine
agent-device logs start                 # Stream app output to that file (requires open first)
agent-device logs read 100 <cursor>     # Page app.log through the daemon from a cursor a logs command returned
agent-device logs clear                 # Truncate app.log and remove rotated app.log.N files (requires a stopped stream)
agent-device logs mark "before submit"  # Insert a timeline marker into app.log
agent-device events 50 100              # Page 50 events starting at cursor 100
agent-device network dump 25 --include all
```

- `logs` works on iOS simulators and devices, Android, and macOS. On Apple targets, capture relies on Unified Logging (`os_log`), so plain stdout and stderr may be missing.
- On iOS physical devices, `logs start` relaunches the session app and `logs stop` ends it. Run `open <app>` again after `logs stop`.
- `logs start` rotates `app.log` by size. Set `AGENT_DEVICE_APP_LOG_REDACT_PATTERNS` to a comma-separated regex list to redact secrets as lines are written. Write `\,` for a literal comma outside `{m,n}`, `[...]`, or `(...)`.
- `open` prints `Session state: <path>`; see [Sessions](/docs/sessions#find-a-sessions-logs-and-artifacts) for the files it holds.
- `events` reads the session timeline, which leaves out typed content. Events are best effort and can be dropped under load. A cursor older than the kept window fails with `EVENT_LOG_CURSOR_EXPIRED` and `details.earliestCursor`.
- `network dump` reads recent HTTP(S) entries from the live Limrun tunnel capture on a Limrun session connected with `--provider-network-logs`. Otherwise it reads `app.log`, or the browser's request history on web. Prefer `--include` over the positional detail level. Web does not expose bodies.
- On iOS, `network dump` can miss requests that the app does not log, so a missing endpoint is not proof. See [Network inspection](/docs/debugging-profiling#network-inspection).

**Audio probes:** `audio probe` samples HTML media elements on the web and host system audio on macOS, where it needs Screen Recording permission. See [Debugging and profiling](/docs/debugging-profiling#audio-probes).

<!-- generated:command audio -->

Probe audio levels.

```bash
agent-device audio probe start [durationSeconds] [bucketMs] | audio probe status | audio probe stop
```

Supported targets: [Audio probe](/docs/capabilities#evidence-and-diagnostics).

Exact behavior: `agent-device help audio`.

<!-- /generated -->

```bash
agent-device audio probe start 10 1000
agent-device audio probe status
agent-device audio probe stop
```

**Crash symbols:** `debug symbols` symbolicates an Apple crash artifact against local dSYMs, writes the symbolicated artifact to `--out`, and prints a compact crash report. See [Crash symbolication](/docs/debugging-profiling#crash-symbolication).

<!-- generated:command debug -->

Inspect Apple crash reports and symbols.

```bash
agent-device debug symbols --artifact <crash.ips|crash.log> (--dsym <App.dSYM> | --search-path <dir>) [--out <symbolicated>] | debug crashes [--match <pattern>] [--limit <n>] [--out <dir>]
```

**`debug symbols`**

| Option | What it does |
| --- | --- |
| `--out <path>` | Output path |
| `--artifact <path>` | Debug symbols: Apple crash artifact path (.ips, .crash, or .log) |
| `--dsym <path>` | Debug symbols: matching .dSYM bundle path |
| `--search-path <dir>` | Debug symbols: directory to scan for matching .dSYM bundles |

**`debug crashes`**

| Option | What it does |
| --- | --- |
| `--out <path>` | Output path |
| `--match <pattern>` | Debug crashes: regex or substring filter on crash report filename |
| `--limit <n>` | Debug crashes: maximum number of reports to return or pull |

Exact behavior: `agent-device help debug`.

<!-- /generated -->

```bash
agent-device debug symbols --artifact crash.log --dsym MyApp.dSYM --out crash-symbolicated.log
agent-device debug symbols --artifact crash.ips --search-path ./build --out crash-symbolicated.ips
agent-device debug crashes --limit 10 --out ./crashes
```

`debug crashes --out` keeps the reports it copied when others fail. Each report has an `outcome`: `pulled`, `failed`, or `not-attempted`. A report that was not copied also has a `reason`, one of `copy-failed`, `copy-timed-out`, `not-delivered`, or `deadline`. If the command selected reports but could copy none, it fails with `debug_crashes_none_copied`. If `--match` selects no report, it succeeds and says that there are no matching reports.

## Tracing

<!-- generated:command trace -->

Start or stop trace capture.

```bash
agent-device trace start [path] | trace stop [path]
```

Exact behavior: `agent-device help trace`.

<!-- /generated -->

```bash
agent-device trace start
agent-device trace start session.trace
agent-device trace stop
agent-device trace stop session.trace
```

- `trace` captures a trace log for the active session; `trace stop` writes or finalizes the artifact at its path. Use it for lower-level session diagnostics than `record` or `logs` provide.

## Remote proxy

<!-- generated:command proxy -->

Expose a local daemon through an HTTP tunnel.

```bash
agent-device proxy [--host <host>] [--port <port>] [--public-origin <origin>] [--daemon-auth-token <token>] [--state-dir <path>]
```

| Option | What it does |
| --- | --- |
| `--state-dir <path>` | Daemon state directory (defaults to ~/.agent-device for packages, or a worktree-scoped dev dir from source) |
| `--daemon-auth-token <token>` | Remote HTTP daemon or proxy auth token (sent as request token and bearer header) |
| `--host <host>` | Proxy: host interface to bind (default: 127.0.0.1) |
| `--port <port>` | Proxy: TCP port to bind (default: 0, choose a free port) |
| `--public-origin <origin>` | Proxy: public HTTP(S) origin for upload tickets |

Exact behavior: `agent-device help proxy`.

<!-- /generated -->

Run `proxy` on the machine that can reach the simulator, emulator, or device, and drive it from another machine through an HTTPS tunnel or an SSH port forward to loopback. It prints a daemon auth token: anyone who has it can control the daemon behind the proxy. Agent-device 0.22 refuses to send the token over plain HTTP to a non-loopback host with reason `insecure_credential_transport`. For a route you already protect, set `AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT=1` in the client environment. Pass `--public-origin` when the tunnel terminates TLS. It gives direct-upload tickets an HTTPS origin. If a ticket points to a non-loopback HTTP URL, the client uploads through the daemon URL by default. With the client override set, it can use the HTTP ticket. See [Remote proxy](/docs/remote-proxy) for the tunnel setup and `connect proxy`.

## Rent a cloud device

`connect cloud` books a hosted iOS, Android or OpenHarmony device through [DeviceRouter](https://agent-device.dev/router). Add `--vendor <id>` to use only that provider. Otherwise, DeviceRouter tries matching providers from lowest to highest price per minute. DeviceRouter is in paid Early Access; see [Device clouds](/docs/device-clouds#devicerouter) for the setup. Every DeviceRouter device is a simulator or an emulator, and each provider offers its own capabilities.

After sign-in, `connect cloud` installs `@agent-device/router`, which adds the ADC, Limrun, Revyl and run.cloud plugins, whenever one of them is missing, and prints one progress line on stderr. If the install fails, it prints the command to run on stderr and books from the providers agent-device supports natively. Copy that command as printed: a source build adds a release tag to it. With `--platform harmonyos` it also installs `@agent-device/harmonyos` when that plugin is missing. An OpenHarmony booking needs the plugin, `hdc` and an ADC plugin that can attach the phone. Without one of them, `connect cloud` names what to install or update. It books nothing, and `--force` leaves the current session running. When the cloud service reports cheaper offers skipped for a missing plugin, `--json` can include `data.cheaperOffers` with `vendor`, `requiredPackage` and `usdPerMinute` for each offer.

Run `agent-device connect list` to compare prices per minute, capabilities, live view support, and availability by vendor and platform. Add `--json` to get the vendor array in `data`. Sign in with `agent-device auth login` or set your cloud API key first. Rows from a newer server also carry `usdMicrosPerMinute` (integer micro-USD per minute) and `minMinutes` (the shortest session). `available` means the vendor is configured and enabled. It does not check capacity.

Add `--live` to ask for fresh availability, for example `agent-device connect list --live --json`. Each row then has `availability: {state, reason?, checkedAt, scope}`. `state` is `available`, `unavailable` or `unknown`. `reason` is one of `sessions_paused`, `vendor_disabled`, `vendor_unconfigured`, `broker_capacity`, `capacity_unknown` or `live_availability_unsupported`. `scope` is always `broker_vendor`. The signal is advisory: it does not promise stock for a device model, and a session request can still fail. If the server does not support the signal, every row reports `unknown` with `live_availability_unsupported` and a `checkedAt` from the local clock. `--live` works only with `connect list`.

Set `AGENT_DEVICE_CLOUD_API_KEY` for the API origin or run `agent-device auth login`. Use the same session name on every command.

Without a session name, `connect cloud` books the session `default`, exactly as `--session default` does. A `connect` with no provider, such as `agent-device connect --platform ios`, books `default` only when no daemon URL or remote config is set by a flag, the environment, or your config file. With a configured daemon or a leased profile, name the session with `--session`; without one, `connect` fails with `REMOTE_SESSION_REQUIRED`. While `default` holds a hosted booking, a command that names no session uses it as `--session default` would, with the same record, lock, identity checks, status, `disconnect` and `disconnect --forget`. A hosted session booked under another name still needs that name. Name the session when you run more than one hosted device or share the machine with other agents.

```bash
export AGENT_DEVICE_SESSION=checkout-ios
agent-device connect cloud --platform ios
agent-device open com.apple.Preferences
# Prints the first interactive snapshot; refs vary.
agent-device disconnect
```

Use `--vendor <id>` to select a vendor. Without `--platform`, `connect cloud` reads the catalog after sign-in, within the connect budget, and uses the vendor's platform when the vendor offers exactly one of `ios` and `android`, or only `harmonyos`. Pass `--platform harmonyos` to book OpenHarmony from a vendor that also offers another platform. Otherwise it fails and lists the bookable platforms the vendor offers, or says it offers none and points to `connect cloud list`. Use `--max-minutes <minutes>` to request a duration of at least 5 minutes. The cloud service refuses a shorter duration, and the CLI reports `INVALID_ARGS` with `details.reason` `invalid_request` and `details.field` `maxMinutes`. The JSON output includes the rental deadline. Pass `--show-viewer` to open the live viewer in your browser.

Use `--max-usd <decimal>` to cap what the session can charge, for example `--max-usd 0.50`. Pass a positive amount in USD with at most six decimal places. The flag is CLI-only: a project config file cannot set it. The capped request uses a separate endpoint, and a server without that endpoint fails with `budget_cap_unsupported` before it starts a device. The CLI never retries without the cap. A cap can shorten the session below `--max-minutes`.

`connect cloud` succeeds only when the assigned device is ready. After the cloud service allocates the session, `connect` reads the device's text size setting (`settings text-size` without a value) over the same route and lease that the next command uses. When the device's provider has no text-size read, `connect` takes an unrecorded snapshot instead. The check never launches an app, changes a setting, or installs a runner. The next command uses the device without another wait. App launch and the UI automation runner start belong to the command that needs them.

One budget of 300 seconds covers the connect for every vendor, paid or owner pool. It starts after sign-in succeeds, so the time you spend signing in is not included. It covers the vendor's platform lookup, the connection lock, allocation, the lease, the device readiness check, and publication. A new booking pauses the budget for the account readiness check and any wait for the account, then resumes with the time that is left. The hosted broker applies each provider's own, shorter allocation limit. A session that ends earlier ends the budget at its deadline.

While `connect` waits, it prints progress on stderr: `allocating`, `waiting on rate limit`, `waiting for lease`, and `checking device`. The session deadline appears when the cloud service reports it. With `--json`, stdout contains one result when the command finishes. A ready result has `ready: true` and `readyElapsedMs`, the milliseconds from sign-in to the device reply. The result also has `timings`, one `{stage, ms}` entry per client stage that ran: `auth`, `lock`, `cleanup`, `plugins`, `create` (the create request and the device grant), `renewal`, `attach`, `lease` (with the first connection to the hosted daemon), `probe`, and `commit`. Entries follow the order in which each stage first ran. A stage that runs again, such as the probe after a credential renewal, adds its time to its first entry. A stage that did not run has no entry. A failed connect logs its stages with `--debug`. `--verbose` prints the same timings in human output. The readiness receipt that `connect` sends to the cloud session API after the result carries these timings, except that `commit` is counted only up to the moment the receipt is built, so it can be lower than in the result. A later retry of that receipt sends them unchanged. Set `AGENT_DEVICE_NO_CLOUD_RECEIPTS=1` to disable readiness and [build receipts](#cloud-build-receipts). `--debug` also logs the time of the receipt itself. When the granted device's model or OS version is known, the human output prints it on a `Device:` line, and the JSON result has `grantedDevice` with whichever of `model` and `osVersion` is known. Without a lease, `model` is the model or name that the hosted daemon lists for the attached device. A lease that names no device reports none.

Save the first `connect cloud --json` result if you need the booking details. The optional `data.metro.mechanism` names the route to Metro. Check `data.metro.prepared` separately to see whether the client prepared Metro. Repeating the same command checks the existing device again and omits both booking hints.

To cancel a new pending booking during allocation or the first device check, run `agent-device disconnect --session <name>` in another terminal. Use the same state directory, cloud API origin and original API key or CLI login account. A bare `disconnect` cancels a pending `default` booking. During sign-in or the account readiness check, press Ctrl-C in the original terminal. No device has been booked yet. If you repeat `connect` for an existing booking, `disconnect` does not interrupt that check and can end the booking after `connect` succeeds.

When `disconnect` cancels the booking, `connect` exits with status 130 and reports `connect_cancelled` with `cleanup: unconfirmed`. Check the result of `disconnect` for confirmation. It confirms the broker has ended the starting session before it releases any proxy lease. A provider call that ignores cancellation can delay teardown. If the broker cannot find the booking yet or a release fails, retry `disconnect` with the same session name. A new booking waits for confirmation that the old one ended.

If the device does not become ready, `connect` tries to end the lease and the hosted session, and fails with exit status 1, or 130 after cancellation. `error.details.cleanup` is `released` when both the lease and the hosted session ended, or `unconfirmed` when either could not be confirmed. When `connect` handles cleanup itself, it requests both releases together. Only a confirmed release or an inactive lease ends a failed connect's lease. Any refusal, including an authorization or lease-scope refusal, keeps the session fenced until a retry confirms the release. `agent-device disconnect --forget --session <name>` clears local state only. For `unconfirmed`, device commands in that session fail with `cloud_connect_rollback_failed` until `disconnect` or the next `connect` confirms the cleanup. Run `disconnect --session <name>` to try again, naming `default` when you connected without `--session`. If the hosted broker cannot confirm the stop yet, retry the same command. Whatever remains ends by itself: a proxy-front lease after its heartbeat TTL (about 5 minutes), and the hosted session at its deadline. `error.details.stage` names the step: `catalog` (the vendor's platform lookup), `lock`, `allocation`, `attach`, `lease`, `probe`, or `publish`. `error.details.reason` names the cause:

| Reason | Meaning |
| --- | --- |
| `connect_timeout` | The session was not allocated, leased, or ready before the budget ended. `details.stage` names the step. |
| `connect_cancelled` | Ctrl-C or a same-session `disconnect` interrupted `connect`. |
| `target_mismatch` | The hosted daemon shows no single booted device for the session, or a retry found a different device than the one `connect` committed. |
| `hosted_lease_grant_refused` | The lease reply named no recognized device, or a device on another target than the connection. Every command of a hosted session checks this too. |
| `probe_unsupported` | The hosted daemon cannot answer the readiness read for this platform. |
| `probe_invalid_reply` | The hosted daemon answered the readiness read with an invalid reply. |

Run the same `connect` again to retry. If the session is already ready, `connect` reads the same device again, under its open app session if one exists, and reports the same session without a new allocation. A ready session in another account is refused with `cloud_connection_credential_mismatch`.

`connect cloud` refuses with `connection_kind_conflict` while the session name holds a direct connection, and a direct `connect` refuses while it holds a hosted one. `--force` does not switch between them: run `disconnect` first. With `--force`, `connect cloud` replaces a hosted connection of the same name, and it ends the old allocation before it creates the new one.

After the device is ready, `connect` reports the readiness time and the granted device's model and OS version, when known, to the hosted broker once. When the session is created, `connect` also sends the session name, if it has 1 to 64 ASCII letters, digits, `.`, `_` or `-`. A report that cannot be delivered is retried by the next command in that session and once before `disconnect` ends the session. A lost report never delays a command or changes its result.

A hosted session can run behind a proxy front, which leases its device the way `connect proxy` does. `connect` takes that lease before the readiness check, and later commands use it. `disconnect` attempts to release the lease after the hosted broker confirms the session ended. If the front is unreachable, the lease ends when its heartbeats stop. After the session deadline, the next session command or `disconnect` removes the expired attachment of a committed session. An unfinished booking keeps its attachment until cleanup confirms that the lease ended. Sessions without a proxy front run commands on the hosted daemon directly, with no lease.

Use `--app-url <url>` to start a hosted session with your app already installed. Use an HTTPS archive URL with ASCII characters only and at most 2048 characters after URL encoding. Characters such as `<` and `>` count as three characters each after encoding. Omit spaces, backslashes, credentials, query strings, and fragments. The service checks the archive and determines which offerings can preload it. You can combine `--app-url` with `--max-usd`; the request requires support for preloading and the cap together. If the service rejects the archive or lacks preload support, connect fails. If you retry a pending connect, pass the same URL and options, or run `disconnect` for that session before changing them.

After sign-in, a new `connect cloud` checks whether the account can start a session before it books one. The check sends the platform and the transports that connect offers to session create, so both agree. It reserves nothing. When the account is blocked, connect names every blocker at once: unfinished setup, a balance below the session minimum, a temporary account limit (`account_throttled`), or a full set of sessions (`concurrency_limit`). In a terminal, it prints each blocker with its link, offers to open the links in your browser, and checks again every 5 seconds, or after the wait an account limit names, for up to 30 minutes. It books as soon as the cloud answers that the account is ready. Press Ctrl-C to stop waiting: connect then fails with `connect_cancelled` (exit 130) and books nothing. A spending cap or budget (`account_cap_exceeded`, `key_budget_exceeded` or `sponsored_budget_exceeded`) does not lift while connect waits, so connect fails at once with every blocker. For a spending cap, the step is to raise the limit in the dashboard. A sponsored budget resets monthly and only support can raise it, so the step asks your team owner to contact support, and names the reset date when the cloud sends it in `error.details.resetsAt`. Without a reset date and with budget left, it offers a shorter session instead. When no vendor matches the request and no account blocker is reported, connect leaves the refusal to session create, which reports `no_vendor_matches` with the requested capabilities. The check counts every running session, including the one a forced replacement ends, so with `--force` connect ignores `concurrency_limit` from the check and session create decides after the old session is released. With `--force`, connect checks the account before it ends the connection it replaces. With `--json`, piped output, or in CI, connect does not wait: it fails once with `ACCOUNT_ACTION_REQUIRED`, lists the blockers in `error.details.blockers` in the order the cloud reports them, and carries the links and amounts described below. A team member gets no setup link and is told to ask the team owner. If the cloud has no readiness check or cannot answer it, connect books as before and session create reports any blocker. Revalidating an existing connection skips the check.

Connect reports an account that must act before a session can start with the code `ACCOUNT_ACTION_REQUIRED` and a typed reason in `error.details`. `setup_required` (HTTP 403) means the account has not finished setup. It carries `setupUrl` for the account owner; a team member gets no link and must ask the team owner. `insufficient_balance` (HTTP 402) carries `requiredUsdMicros`, `availableUsdMicros`, `shortfallUsdMicros` and, when the server offers a billing link on the cloud API origin, `topUpUrl`. Add credit at that link, or choose a cheaper eligible configuration. The CLI opens it only when you accept the readiness prompt in a local terminal. `key_budget_exceeded` and `account_cap_exceeded` mean a spending limit was reached. `budget_exceeded` (HTTP 422) is an `INVALID_ARGS` failure and carries `maxUsdMicros` and `minimumUsdMicros`. Raise `--max-usd` or choose a cheaper eligible configuration. Amounts are integer micro-USD strings. A server that sends a bare 402 yields `insufficient_balance` with no amounts. If the API already returned a session ID, run `disconnect --session <name>` to clear the pending connection. Name `default` when you connected without `--session`, because a plain `disconnect` can target another connection.

When the cloud service rate limits a session start (HTTP 429, `rate_limited`), `connect` waits the number of whole seconds in `Retry-After`, and at least 2 seconds. It prints `waiting on rate limit` and sends the same request again. If the wait does not fit in the remaining connect budget, connect fails at once with the reason `rate_limited` and says when to try again. A `concurrency_limit` refusal from session create fails at once; only the readiness check waits for a free session.

Use `--needs <capability,...>` to require every listed capability. For example, `agent-device connect cloud --platform android --needs adb,viewer` requires ADB and live view. If no vendor matches, check the platform and capabilities with `connect list`. If the cloud session API tries another vendor after an allocation fails, the connect output names the unavailable vendor.

The cloud API decides the device target of a session. A session it attaches as `tv` binds the connection, its lease and its commands to `tv`; any other session binds them to `mobile`. `--target <mobile|tv>` only confirms that target: the session is allocated first, so when it serves another target, `connect` ends that session and fails with `INVALID_ARGS`, naming both targets in `error.details`. Commands in the session run on its target: a command `--target` that names another one fails with `INVALID_ARGS`. `connect --force` does not switch the target of an active hosted connection: a `--target` other than the active one fails with `INVALID_ARGS` before the active session ends, so run `disconnect` first.

Use `--device <model>` to pick a catalog device model, such as `iphone`, `ipad`, or `pixel-9`. Use `--os <version>` to pick an OS version, such as `"iOS 26"` or `26`. A bare major version takes the platform name from `--platform`. If no provider offers that device and OS pair, connect reports that the device is unavailable.

A connect is never resumed. If it times out, is interrupted, or the process stops, run `connect` again: it first tries again to end what the earlier attempt left. It starts a new allocation only after the cloud API confirms that end. Until then it fails and keeps the earlier allocation's record, so a later `connect` or `disconnect` can retry. `error.details.reason` is the reason the cleanup failed, such as `cloud_session_not_found`, or `cloud_connect_rollback_failed` when there is none, and the hint names `disconnect --forget`, which clears local state only. Use the original hosted account if you signed in interactively, or the original API key, so that cleanup can find the earlier allocation. `disconnect` also ends what an unfinished connect left, under the same rule: it keeps the record and fails with `cloud_connect_rollback_failed` until the proxy front confirms the lease release. Disconnect can interrupt device commands still running in that session. If the CLI cannot verify the account or the hosted broker cannot confirm the session ended, the CLI keeps an active connection available. Retry `disconnect` under the owning account. Once local cleanup starts, the CLI blocks device commands until `disconnect` succeeds. If the CLI reports a malformed, unreadable, or unsafe connection record, verify the allocation with the hosted broker under the original account. End any active session there before repairing local state.

Use `AGENT_DEVICE_CLOUD_BASE_URL` for a custom cloud session API endpoint. Cloud API URLs require HTTPS or loopback HTTP by default. If you already protect the route, set `AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT=1` in the CLI process to allow plain HTTP to a non-loopback cloud API URL. Device endpoints require TLS or loopback for local testing. If you use an API key with a custom origin, set `AGENT_DEVICE_CLOUD_API_KEY_ORIGIN` to that origin for both commands. A session lookup or release that returns 404 leaves the local record in place. If the origin answers with a redirect, a web page, or a successful response that is not JSON, the command fails at once with `cloud_api_unexpected_answer`, which names the origin and HTTP status. A 5xx answer, web page or not, counts as temporary instead. Set `AGENT_DEVICE_CLOUD_BASE_URL` to the cloud API origin. Such an answer to a session start does not prove that nothing started: `connect` still looks the session up and tries to end it, and reports `cleanup: unconfirmed` until the cloud API confirms. `disconnect` records a release only from an empty 202 or 204, or a reply that shows the session ended.

An installed plugin package can drive a cloud session when its provider declares hosted attachment support. `connect cloud` offers the cloud API each such package, so automatic selection never picks a session the CLI cannot drive. The session runs in its own local daemon, which loads only the package the session names and gives it only the session's scoped credential. That daemon stops about a minute after its booking ends. If the package is missing, inactive, or incompatible, `connect` fails with `cloud_plugin_required` and names the package in `error.details.package`. Install or update the package and retry. `disconnect` ends the cloud session even when the package is no longer installed.

By default, the daemon ends an idle session after five minutes without commands, which also stops port forwarding and log capture. To restore them, run `open <app> --metro-port <port>`, then `logs start`. If the provider plugin declares `keepsIdleDevice`, the session stays open until its credential ends, at the latest at the booking deadline. Renewing the credential restarts the daemon, which then uses the new end.

The scoped credential ends at its expiry time, or earlier if its issuer rejects it. Device commands then fail with `cloud_attachment_token_rejected`. Run the same `connect` again: it stops the session's local daemon, renews the credential for the same device, and checks the device again. It never books a second device. `connect` also renews a credential that ends within 5 minutes, before the session deadline. Device commands stay blocked from the renewal until that check passes. If the check fails or the renewal is interrupted, they stay blocked until a later `connect` completes it.

`vendor_unavailable` can mean a busy device or a provider outage. If the provider cannot preload the app from `--app-url`, you get `app_preload_failed`. Neither booking refusal starts a session. Check the service message and wait the reported delay before retrying. With `--json`, read `error.message`, `error.details.reason` and, when available, `error.details.retryAfterSeconds`. For these refusals, the CLI shows only short, plain service messages. It accepts `Retry-After` in whole seconds up to 86,400 (one day) and ignores HTTP dates.

For a new booking that returns `vendor_unavailable`, run `connect` again or choose another `--vendor`. For `app_preload_failed`, check that `--app-url` serves the app archive and run `connect` again.

If renewal of an established session returns `vendor_unavailable`, the session keeps running. Connect again later or run `disconnect` to end it. If renewal fails during the first connection check, `connect` rolls back the new session. Follow any cleanup instructions before booking again.

`client_upgrade_required` means the cloud service needs a newer agent-device for the request. The hint shows the server's explanation, or a generic one when the server sends none, followed by the upgrade command, `npm install -g agent-device@latest`. `cloud_session_ended` means the cloud session ended or its deadline passed; run `disconnect --session <name>`, then `connect` to book a new session. Name `default` when you connected without `--session`.

Use the CLI with the session name to control the rental. MCP returns `cloud_connection_owns_session` for device commands that name a cloud-owned session.

## Remote Metro workflow

For local profile files, create an `agent-device.remote.json`:

```json
{
  "daemonBaseUrl": "https://bridge.example.com/agent-device",
  "daemonTransport": "http",
  "tenant": "acme",
  "runId": "run-123",
  "session": "adc-ios",
  "sessionIsolation": "tenant",
  "platform": "ios",
  "leaseBackend": "ios-instance",
  "metroProjectRoot": ".",
  "metroProxyBaseUrl": "https://bridge.example.com"
}
```

```bash
agent-device connect --remote-config ./agent-device.remote.json
agent-device open com.example.myapp --relaunch --session adc-ios
# Prints the first interactive snapshot; refs vary.
agent-device disconnect --session adc-ios
```

Name the profile's session on each command. Without it, a command reaches the hosted `default` session when one is booked, and `disconnect` would end that rental.

For self-contained scripts, pass the same profile to each step:

```bash
agent-device install-from-source https://example.com/builds/Demo.app.zip --remote-config ./agent-device.remote.json --platform ios
agent-device open com.example.myapp --remote-config ./agent-device.remote.json --relaunch
# Prints the first interactive snapshot; refs vary.
agent-device disconnect --remote-config ./agent-device.remote.json
```

- `connect --remote-config <path>` uses a local profile with the host, tenant/run, and optional session, platform, lease backend, and Metro settings. Both save connection state and defer the device lease and Metro preparation until a command needs them (including a `batch` step that opens an app). Supply provider credentials when `connect` drives the provider from the client. A configured remote daemon uses its own provider credentials.
- Cloud auth: `connect` uses your stored CLI session, and starts login in an interactive shell. For DeviceRouter CI, set `AGENT_DEVICE_CLOUD_API_KEY` to a DeviceRouter key (`dr_live_…`). Manage the CLI session with `agent-device auth status`, `auth login`, and `auth logout`. Interactive login prints the code that the browser page must show; approve only when they match. When the cloud rotates the session credential during a refresh, the CLI stores the replacement and any session expiry. One command refreshes a stored session at a time; a command that waits too long fails with a session-file lock timeout, so retry it. A revoked session fails with `cli_session_revoked`, a refresh without a token fails with `cli_session_refresh_unanswered`, and a session directory that cannot be written fails with `cli_session_store_unwritable`. A refresh goes only to the cloud origin stored with the session: an `AGENT_DEVICE_CLOUD_BASE_URL` with another origin fails with `cloud_login_origin_mismatch` until you log in again or unset it. A session saved by an older CLI fails with `cli_session_issuer_unverified`; run `agent-device auth login`. Except for logout, which refuses redirects, cloud auth requests follow at most three redirects on the same origin. A 307 or 308 resends the POST; a 301, 302 or 303 continues as a GET without the body. A redirect to another origin, a fourth redirect, or a target with no readable Location or with a username or password fails with `cloud_auth_redirect_refused` before anything is sent to it.
- `AGENT_DEVICE_CLOUD_BASE_URL` overrides the cloud API origin.
- On a connection with a lease provider, such as the cloud or `connect proxy`, every command must name the session with `--session`, `AGENT_DEVICE_SESSION`, or config, or it fails with `REMOTE_SESSION_REQUIRED`. The exception is a hosted cloud session named `default`, which commands without a session use. On other profiles, commands without a session use the most recent connection, which is safe only for one sequential workflow. To replace a connection, pass `--session <name> --force`.
- After `connect`, normal commands reuse the connection. `connection status` shows `leaseId=pending` until the first command that needs a device.
- End with `disconnect` to release the lease and stop the Metro companion. It does not stop your Metro server. If it cannot release the lease, it prints the lease id so you can release it manually.
- `metroProxyBaseUrl` is the bridge origin; do not add `/api/metro/...` paths. `metroPublicBaseUrl` is only for direct bundle hints without a bridge.

### Cloud catalog

Use `connect cloud list` to pick a device. It prints each device, its OS versions, and the offers for each OS. The cloud service decides the groups, labels, and order. Use `connect cloud list` for the catalog when a provider owns the name `list`.

Skip offers without a `book` hint. Pass the hint’s flags to `connect cloud` with a unique session name. If the hint omits `--platform`, specify the offer’s platform. If it omits `--os`, use a configuration without an `osVersion` default. Do not infer `--os` from the display. [Fixed images and pools](/docs/device-clouds#devicerouter) can list versions you cannot select.

```bash
agent-device connect cloud list --platform ios
agent-device connect cloud list --device iphone-17e --os "iOS 27"
agent-device connect cloud --session <name> <book flags>
```

Authenticate with the selected cloud's CLI login or `AGENT_DEVICE_CLOUD_API_KEY`. A custom origin also requires the key's origin in `AGENT_DEVICE_CLOUD_API_KEY_ORIGIN`.

| Catalog option | What it does |
| --- | --- |
| `--config <path>` | Read operator settings, including the state directory, from this config file |
| `--state-dir <path>` | Read the stored CLI login from this state directory |
| `--platform <platform>` | Show only devices of this platform |
| `--form <form>` | Show only devices of this form, for example `phone` or `tablet` |
| `--device <model>` | Show only this device |
| `--os <version>` | Show only this OS version, for example `"iOS 27"` |
| `--vendor <id>` | Show only offers from this vendor |
| `--live` | Request advisory availability |
| `--json` | Print the offer rows as JSON |

You can set default filters with the `platform` and `device` config file keys. The `osVersion` key works only in a user config file or in a config file you select with `--config`. A project `agent-device.json` rejects it. Command-line filters take precedence. A filter value that matches no device prints an empty catalog with a note.

The following option table describes `connect [provider]`.

<!-- generated:command connect -->

Configure remote or provider state.

```bash
agent-device connect [cloud] list [--platform ios|android|harmonyos] [--form <form>] [--device <model>] [--os <version>] [--vendor <id>] [--live] [--json] | connect cloud [--platform ios|android|harmonyos] [--vendor <id>] [--max-minutes <minutes>] [--max-usd <decimal>] [--app-url <url>] [--needs <capability,...>] [--device <model>] [--os <version>] [--show-viewer] | connect [provider] [--target <target>] [--remote-config <path>] [--daemon-base-url <url>] [--tenant <id>] [--run-id <id>] [--lease-id <id>] [--lease-backend <backend>] [--force] [--no-login]
```

| Option | What it does |
| --- | --- |
| `--remote-config <path>` | Load remote host + Metro workflow settings from a specific profile file |
| `--daemon-base-url <url>` | Explicit remote HTTP daemon base URL. Skips local daemon startup. Health checks count toward the command timeout. |
| `--tenant <id>` | Tenant scope identifier for isolated daemon sessions |
| `--run-id <id>` | Run identifier used for tenant lease admission checks |
| `--lease-id <id>` | Lease identifier bound to tenant/run admission scope |
| `--lease-backend ios-simulator\|ios-instance\|android-instance\|harmonyos-instance\|macos-app` | Lease backend for remote tenant connection admission |
| `--provider-app <ref-or-path>` | Cloud provider app reference or local app path used when creating hosted WebDriver sessions |
| `--provider-os-version <version>` | Provider OS version. Use --os to select a DeviceRouter offering |
| `--provider-device-type real\|virtual` | TestMu AI device pool: real devices or virtual devices (emulators and simulators). Defaults to virtual |
| `--provider-project <name>` | Hosted cloud provider project label |
| `--provider-build <name>` | Hosted cloud provider build label |
| `--provider-session-name <name>` | Hosted cloud provider session label |
| `--provider-device-orientation portrait\|landscape` | Screen orientation a hosted cloud provider session starts in. Set this rather than rotating after launch: a session that boots landscape renders login webviews landscape |
| `--provider-geo-location <country>` | Hosted cloud provider IP geolocation country code, for example US |
| `--provider-timezone <zone>` | Hosted cloud provider device time zone, for example New_York |
| `--provider-appium-version <version>` | Hosted cloud provider Appium server version, for example 3.2.0. Without it each provider starts its own default (Appium 1.x on BrowserStack) |
| `--provider-language <language>` | Hosted cloud provider app language, for example Fr |
| `--provider-locale <locale>` | Hosted cloud provider device locale, for example Fr |
| `--provider-network-profile <profile>` | Hosted cloud provider named network condition profile, for example 4g-lte-advanced-good. Mutually exclusive with --provider-custom-network |
| `--provider-custom-network <shape>` | Hosted cloud provider custom network shape. Mutually exclusive with --provider-network-profile |
| `--provider-no-resign-app` | iOS only: keep an Enterprise-signed app as uploaded instead of letting the provider re-sign it, which strips entitlements such as push notifications |
| `--provider-network-logs` | Limrun: capture session network traffic; artifacts and close write it as a HAR file on the daemon host and print its path and any capture failures; after a remote or proxy close, they also print the id of a redacted download if one could be prepared. Pass --provider-network-hosts with your app API hosts. Captured traffic exits through the daemon host, the HAR on the daemon host holds raw headers and bodies, certificate-pinned hosts and HTTPS hosts without HTTP/2 fail to connect, and DNS-over-HTTPS bypasses the capture |
| `--provider-network-hosts <list>` | With --provider-network-logs: comma-separated hosts to capture, such as your app API hosts (exact hosts, wildcards like *.example.com, or localhost:&lt;port> routes). Replaces the noisy default of common public domains plus localhost:8081 |
| `--provider-egress-hosts <list>` | Limrun: route only these comma-separated hosts (exact hosts, wildcards like *.example.com, or localhost:&lt;port> routes; at most 64 domains) through the daemon host, without inspection or a HAR file. Traffic exits from the machine running the daemon, which must stay connected, and DNS-over-HTTPS in the app bypasses the routing. Cannot be combined with --provider-network-logs |
| `--aws-project-arn <arn>` | AWS Device Farm project ARN for hosted WebDriver sessions |
| `--aws-device-arn <arn>` | AWS Device Farm device ARN for hosted WebDriver sessions |
| `--aws-app-arn <arn>` | AWS Device Farm app ARN attached to hosted remote access sessions |
| `--aws-region <region>` | AWS region for Device Farm API calls |
| `--aws-interaction-mode INTERACTIVE\|NO_VIDEO\|VIDEO_ONLY` | AWS Device Farm remote access interaction mode |
| `--force, --overwrite` | Replace an active connection |
| `--no-login` | Connect: fail instead of starting implicit cloud login |
| `--vendor <id>` | Connect cloud: choose a device vendor |
| `--max-minutes <minutes>` | Connect cloud: request a maximum session duration in minutes; the cloud service requires at least 5 |
| `--max-usd <decimal>` | Connect cloud and DeviceRouter builds: cap the charge in USD, for example 0.50 |
| `--app-url <url>` | Connect cloud: preload an app from an HTTPS archive |
| `--needs <capability,...>` | Connect cloud: require each of these comma-separated capabilities |
| `--show-viewer` | Connect cloud: open the live viewer in the browser |
| `--target mobile\|tv\|desktop` | Device target class to match |
| `--os <version\|range>` | Proxy lease: OS version or range the backend picks the device by (Android: API level); refused without such a backend |
| `--image-tag <tag>` | Proxy lease: Android system image tag the backend picks the device by; refused without such a backend |
| `--device-mode <slim\|full>` | Proxy lease: iOS simulator mode (slim or full) the backend leases; refused without such a backend |
| `--device-baseline <name>` | Proxy lease: saved device state (baseline) the backend restores on the leased device; refused without such a backend |
| `--device-needs <feature,...>` | Proxy lease: slim simulator features to keep running, for example push,contacts; refused without such a backend |
| `--physical` | Proxy lease: ask the backend for a physical device instead of a simulator or emulator; refused without such a backend |

Exact behavior: `agent-device help connect`.

<!-- /generated -->

<!-- generated:command disconnect -->

Clear remote connection state and release leases.

```bash
agent-device disconnect [--shutdown] [--forget] [--all]
```

| Option | What it does |
| --- | --- |
| `--forget` | Disconnect: clear the named hosted connection locally. The rental may continue until its deadline |
| `--all` | Disconnect: release every remote connection saved in the state directory, also a booking that a stopped connect left |
| `--shutdown` | close, disconnect: also shut down the session device where supported; a Limrun instance agent-device created is deleted with its data, an attached one keeps running. close also releases a lease or attachment kept on close |

Exact behavior: `agent-device help disconnect`.

<!-- /generated -->

A hosted session serves only the cloud identity that booked it: the same cloud API origin, and the same API key or the same CLI login account. An API key and a CLI login are different identities, even for one account. Another API key, another `AGENT_DEVICE_CLOUD_API_KEY_ORIGIN` or `AGENT_DEVICE_CLOUD_BASE_URL`, and a CLI login for another account are other identities. When no API key is set, the stored CLI login is the identity, even after it expires. Device commands, `connection status`, `connect`, `disconnect` and `disconnect --forget` refuse a credential of another identity with `cloud_connection_credential_mismatch`, and `connection status` then shows no lease, device or vendor. Device commands and `connection status` also need a readable record that names the booking's account and matches the saved connection. A caller with no API key and no stored CLI login is admitted to a booking whose record names its account. Plain `disconnect` still needs the owning credential to end the rental. When an unfinished connect left a record that names no account and the hosted session already ended, `connect` refuses every credential with `cloud_connection_credential_mismatch`, because nothing shows who owns the lease. Run `disconnect --forget --session <name>`, naming `default` if you connected without `--session`, then connect again. A command that names no session uses `default` while it holds a current booking. A bare `disconnect` also targets a pending `default` booking or retries its unfinished cleanup. Otherwise it fails with `REMOTE_SESSION_REQUIRED` before any identity check. A session command removes an expired booking only for a caller admitted to it, and only when the saved connection matches the record.

If the original account is unavailable or the hosted broker cannot confirm the allocation, first check the original account and end any active rental. To clear the local hosted connection, run `agent-device disconnect --forget --session <name>`. Forget refuses only a credential that names another identity. If no record names the account, or the saved connection and its record name different bookings, forget still clears local state and does not use the saved attachment credentials. If neither a readable record nor a saved connection exists, forget refuses any credential. When forget refuses your credential, unset `AGENT_DEVICE_CLOUD_API_KEY` and retry `disconnect --forget`. If a stored login still blocks it, revoking that login ends devices booked with it. Run `agent-device auth logout` with the same `--state-dir`, then run `disconnect --forget` again. If the saved connection and its record name different bookings, plain `disconnect` refuses with `cloud_connection_changed`: run `disconnect --forget`, then connect again. Otherwise the CLI briefly attempts to stop the local hosted plugin daemon or release a proxy-front device lease with the saved attachment credentials. A rental may continue on the hosted broker until its deadline. If the local daemon might still be running, the CLI prints the command to stop it.

To disconnect a legacy cloud profile, set `AGENT_DEVICE_DAEMON_BASE_URL` to its saved daemon URL. Provide that daemon's token with `--daemon-auth-token` or `AGENT_DEVICE_DAEMON_AUTH_TOKEN`, then run `agent-device disconnect --session <name>`. If the daemon cannot confirm release or absence of the saved lease, the CLI keeps the connection so you can retry. To clear the saved legacy profile without contacting its daemon, run `agent-device disconnect --forget --session <name>`.

If agent-device cannot read or parse a session's own saved connection file or the active-session pointer, it cannot establish which session owns that file. It keeps the file and refuses with `connection_record_owner_unknown`. A session's own saved connection file that cannot be read refuses every command that uses that session's saved connection. An unreadable active-session pointer refuses `connect` and any command that rewrites the saved connection. The error names the file. Make it readable, or remove it if no session needs it. A file from an older build whose owner cannot be proven is left in place and is not used. A command that only reads the saved connection, such as `connection status`, changes no file. It uses an older build's file for the session where that file is, and it treats a file that fails validation as no connection. Only a command that saves or removes the saved connection moves an older file to its session's own file, or removes a file that fails validation. If an older file cannot move because its session's own file already exists, that command refuses with `connection_session_mismatch`. The refused file is kept, and so is the occupied session file. This is also true when both files name the same session, and when the occupied file cannot be read. An older file moves with a hard link. If the volume or the file's permissions refuse that link, the command refuses with `connection_record_migration_unsupported` and keeps the older file. The error names that file and the session's own path. If no file is at that path, rename the older file to it. If you ran an unnamed `disconnect`, retry with the exact `--session` value from the error. Remove the older file only if no session needs it.

`auth login` signs the CLI in to your [DeviceRouter](https://agent-device.dev/router) account, which `connect cloud` and `connect list` use. In CI, set `AGENT_DEVICE_CLOUD_API_KEY` instead.

`agent-device auth logout` removes the local login first, then asks the cloud that issued it to end the session. **Revoking the login ends all devices booked with it.** If the cloud is unreachable or does not support logout, the command still succeeds locally. Revoke the session in the cloud dashboard. With `--json`, `removed` reports local removal and `cloudSessionEnded` is true only when the cloud confirms the session ended or already expired. `auth login --force` replaces the local login without revoking the previous session.

<!-- generated:command auth -->

Manage cloud login state.

```bash
agent-device auth status|login [--force]|logout
```

**`auth status`**

Reads no options.

**`auth login`**

| Option | What it does |
| --- | --- |
| `--force, --overwrite` | Sign in again over a valid CLI session |

**`auth logout`**

Reads no options.

Exact behavior: `agent-device help auth`.

<!-- /generated -->

<!-- generated:command connection -->

Inspect a saved connection or hosted session cost.

```bash
agent-device connection status | connection cost <cloud-session-id>
```

Exact behavior: `agent-device help connection`.

<!-- /generated -->

## Session inspection

<!-- generated:command session -->

List sessions, show the state dir, or publish a script.

```bash
agent-device session list | session state-dir | session save-script [path] [--force]
```

**`session list`**

Reads no options.

**`session state-dir`**

Reads no options.

**`session save-script`**

| Option | What it does |
| --- | --- |
| `--force, --overwrite` | Overwrite an existing --save-script target instead of refusing |

Exact behavior: `agent-device help session`.

<!-- /generated -->

```bash
agent-device session list
agent-device session list --json
```

- `session list` shows the active daemon sessions visible to your request scope: your workspace, or the named session scope when `--session` or `AGENT_DEVICE_SESSION` is set. A session that holds a device lease appears only when the request sends that session's lease id. Run the command from the saved connection that owns the session — the CLI sends the saved lease id with every command — or pass `--lease-id <id>`. Through a [shared proxy without tenant isolation](/docs/sessions#session-visibility), the list contains only sessions whose lease ID you send. Add `--json` for raw session metadata.
- `session list --json` reports `kind`, `model`, and `osVersion` flat on each entry when the host reported them: read `sessions[0].osVersion`, not `sessions[0].device.osVersion`, which is the device name.

## Cloud provider artifacts

<!-- generated:command artifacts -->

List daemon or cloud provider session artifacts.

```bash
agent-device artifacts [provider-session-id] [--provider <name>]
```

| Option | What it does |
| --- | --- |
| `--provider <name>` | Cloud provider name for provider-scoped commands |
| `--provider-session <id>` | Cloud provider session id or ARN |

Exact behavior: `agent-device help artifacts`.

<!-- /generated -->

```bash
agent-device artifacts --provider browserstack --provider-session <webdriver-session-id> --json
agent-device artifacts --provider aws-device-farm --provider-session <remote-access-session-arn> --json
```

- `artifacts` lists the provider-hosted videos, logs, and dashboard links as `cloudArtifacts`. See [Device clouds](/docs/device-clouds#compare-providers) for what each provider returns.
- To look up a past session, pass `--provider <name>` and `--provider-session <id>`.
- Providers can finish their URLs only after the session stops, so retry `artifacts` if the first response is `pending`.

## MCP server

<!-- generated:command mcp -->

Start MCP server.

```bash
agent-device mcp [--structured]
```

| Option | What it does |
| --- | --- |
| `--structured` | MCP: advertise tool output schemas and return structuredContent; results are text only by default |

Exact behavior: `agent-device help mcp`.

<!-- /generated -->

Run `agent-device mcp` from an MCP client that supports direct tools. Configure the server with `AGENT_DEVICE_*` environment variables in the client's server entry; tool calls cannot pass them. For client setup and what MCP does not expose, see [AI agent setup](/docs/agent-setup#mcp-server).

## Provider plugins

<!-- generated:command plugins -->

Manage installed provider plugins.

```bash
agent-device plugins list|add <package[@version]|path.tgz>|update <package>|remove <package> [--state-dir <path>]
```

Exact behavior: `agent-device help plugins`.

<!-- /generated -->

```bash
agent-device plugins add @agent-device/testmu
agent-device plugins list --json
```

Provider plugins add device providers that agent-device does not bundle. Installing one requires npm on your host. `plugins list --json` works without a daemon; `daemon status` shows which providers a running daemon registered. See [Provider plugins](/docs/plugins).

## iOS physical-device prerequisites

For CLI-discoverable setup guidance, run `agent-device help physical-device`.

- Older devices that `devicectl` does not return use the XCTest backend. Keep them connected by cable: `devices` can leave out one that macOS `usbmuxd` does not list, because agent-device cannot control it.
- CoreDevice-backed devices use USB (usbmux) when connected by cable and the CoreDevice tunnel over Wi-Fi. agent-device selects the tunnel even when Finder's "Show this iPhone when on Wi-Fi" is enabled.
- XCTest-backed devices support open, close, interactions, snapshots, and screenshots. App inventory, install, logs, performance sampling, recording, deep links, and launch arguments need CoreDevice.
- For Xcode, pairing, Developer Mode, and Apple runner signing, see [Installation](/docs/installation#ios-physical-device-prerequisites).

## iOS SpringBoard, widgets, and system-UI surfaces

For CLI-discoverable workflow guidance, run `agent-device help ios-system-ui`.

- `agent-device open com.apple.springboard --platform ios` binds the session to SpringBoard on iOS simulators and physical iPhones. The widget add, edit, and remove flow is verified on simulators only.
- Two steps of the widget flow need coordinates: the long-press on empty space that starts edit mode, and the unlabeled widget-gallery search results.
- SpringBoard labels vary by iOS version and language, so read them from the current snapshot instead of hard-coding `Edit` or `Add Widget`.
- Open the app under test again to return to normal app automation.
