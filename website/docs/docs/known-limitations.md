---
title: Known limitations
---

Platform constraints that change what you see during automation, and what to do instead.

## iOS: "Allow Paste" dialog never appears

iOS 16+ shows an "Allow Paste" system prompt when an app reads `UIPasteboard.general` in the foreground. When `agent-device` launches or activates an iOS app, it does so through the Apple runner (an XCUITest runner), and iOS silently grants pasteboard access in that context, so the prompt never appears.

This Apple platform constraint affects every XCUITest-based automation tool.

**Workarounds:**

- **Pre-fill the pasteboard** with the text the app will read, before it reads:
  ```bash
  agent-device clipboard write "some text" --platform ios --udid <simulator-udid>
  ```
- **Test the dialog manually.** XCUITest-based automation cannot exercise the "Allow Paste" UX.

## iOS simulator: `simctl pbcopy` writes nothing under Xcode 27

Under Xcode 27, `xcrun simctl pbcopy <udid>` exits 0 but leaves the simulator's pasteboard empty.
`simctl pbinfo` then lists a `Promised` item that reads back empty.

Use `agent-device clipboard write` instead: on an iOS simulator it writes the pasteboard from inside
the device and does not depend on `simctl pbcopy`. A tvOS simulator has no pasteboard that
`agent-device` can write from inside the device, so `clipboard write` on tvOS still uses
`simctl pbcopy` and is subject to this problem.

## iOS: system prompts that ask for typed text accept no automated input

iOS shows some prompts outside the app under test: an Apple ID password field, a Screen Time passcode, a device passcode request. `fill` and `type` act inside the app under test, so they cannot enter text into these prompts, and no command enters text there. A prompt that only asks to continue or to cancel is answerable. A prompt that waits for typed text needs a person at the device.

**Workarounds:**

- **Avoid the prompt** with the `settings` channel: `settings permission grant <permission>` pre-grants a permission before the flow, and `settings faceid match` passes a biometric check without the passcode prompt. `settings` on iOS is simulator-only.
- **Answer without typing** with the `alert` channel: `alert accept` and `alert dismiss` press a recognized button, and `alert accept --label "<button>"` or `alert dismiss --label "<button>"` presses a button by its exact label.

## iOS simulator: URLs longer than 2,047 bytes

`xcrun simctl openurl` keeps only the first 2,047 bytes of a URL and still reports success. On an iOS
simulator, `open` percent-encodes the URL, refuses one that is longer in that form with `details.reason` `ios-simulator-url-too-long` and does not
open it.

## iOS: `alert` recognizes English labels only

On iOS simulators and devices, `alert accept` and `alert dismiss` recognize English button labels only. When `open` answers the `Open in "<App>"?` prompt, it still does so in a simulator's preferred languages. For other prompts, when the device runs in another language, the prompt's buttons carry localized labels, so `alert` fails with `alert_button_not_found` and presses nothing. The error lists the buttons in `details.alertButtons`.

**Workaround:** for a system prompt, pick the button from `details.alertButtons` and run `alert accept --label "<button>"` or `alert dismiss --label "<button>"`. For an app's own alert, run `snapshot -i` and `press @ref`.

## Android: non-ASCII text on real devices needs `--test-ime`

`adb shell input text` cannot type non-ASCII text (for example Chinese characters or emoji) on any Android system image. `agent-device` installs its own headless test IME (`android-ime-helper`) to type that text. The test IME also keeps the on-screen system keyboard out of snapshots.

- **Emulators**: the test IME turns on automatically on `open`. Non-ASCII `fill` and `type` work without setup.
- **Real devices**: pass `--test-ime` to `open` to opt in. It is off by default on real hardware because a stuck helper IME leaves the real keyboard unavailable until restored. `agent-device` restores the previous IME when the session closes, and on daemon startup if a previous session crashed. If the keyboard still looks stuck, `agent-device doctor` flags it and prints the exact `adb shell ime set <id>` command that restores it.
- **`test` and `replay`**: pass `--test-ime` or `--no-test-ime` to the flow command, or set `testIme` in config. The setting applies to every session the flow run opens. Use this when a Maestro `eraseText` or non-ASCII `fill` step runs in a session the flow owns.

If a stale input session drops a `fill` commit, `agent-device` rebinds the helper and retries once. If it cannot confirm the rebind, text entry stops until it can. If keyboard restoration cannot read its recovery record, `close` reports a failure and keeps the record so startup recovery can retry.

With the test IME, `type` and `fill` fail if the helper does not acknowledge the command; `type` also fails if no editor is focused. For an older helper, reinstall a current version and reopen the session.

If the helper cannot be installed (locked-down managed devices, some cloud providers), text entry falls back to ASCII-only `adb shell input text`, and non-ASCII `fill` and `type` report that they cannot enter the text.

## Android: first helper install can wait on an OEM install dialog

Some OEM builds make the first install of a package go through the system package installer, and `adb install` waits until someone confirms it on the device screen. This applies to both `agent-device` helper APKs (the snapshot helper and the test IME), once per package. On ColorOS (reported on an OPPO Find N6), the first install needs two taps: confirm the install, then dismiss the completion screen. Later installs of the same package are silent.

On such a device, an unattended first Android snapshot times out with a helper install failure. Its hint tells you to check the device screen for a pending install confirmation. Confirm the prompts on the device and retry. If no dialog is showing, restart the ADB server as the hint says.

## Android: WSL needs Linux platform-tools

Under WSL, the Windows `adb.exe` (for example from an `ANDROID_HOME` under `/mnt/c`) answers `adb version` but treats every host path as a Windows path, so recordings, pulls, and installs fail.

Install Linux Android platform-tools inside WSL, put them first on `PATH`, and point `ANDROID_HOME` at a Linux SDK. `agent-device doctor` fails the toolchain check with reason `android_adb_windows_binary_on_posix_host` when `adb` reports a Windows install path or reports that it is running on Windows. The same check catches a Windows `adb.exe` reached from macOS or Linux through WSL interop or Wine.

## Android: clipboard write needs a `cmd clipboard` shell command

On Android 16 (API 36), `adb shell cmd clipboard` exits with status **0** but never touches the clipboard; it prints `No shell command implementation.` on stderr. AOSP's clipboard service has no shell command implementation (not at `android13-release` through `android16-release`, nor on AOSP `main`), and physical devices ship the same service.

The clipboard write rides that shell command, so `agent-device` checks each device once and refuses instead of reporting a false success:

- `capabilities` omits `clipboard write` on such a device.
- `clipboard write` fails with `UNSUPPORTED_OPERATION` and reason `android_clipboard_shell_command_unavailable`, instead of reporting "Clipboard updated".

## Android: clipboard read runs through the test IME

Android 10+ restricts clipboard reads to the app with input focus or the current input method service, and `adb shell` is neither. `agent-device` reads the clipboard through its bundled test IME instead — an input method service may read the clipboard, and `agent-device` already installs and activates that IME. The current daemon must have activated the test IME. The IME must still be active. A read never activates it.

- Check `clipboardActions.read` in the `capabilities` output. The command list includes `clipboard` even when only writes are available.
- After a daemon restart, or if another daemon activated the helper, Android can still show the test IME as active. Reopen the session with `open --test-ime` through the daemon that will read the clipboard.
- Without a confirmed activation, `clipboard read` fails with `UNSUPPORTED_OPERATION` and reason `android_clipboard_read_route_unavailable`. Open a session with the test IME enabled (default for emulators, `open --test-ime` to opt in on a device), then retry.
- Clipboard reads do not require a focused editor. The active test IME returns `text: ""` when Android reports no clip and the read returns no data. If the checks disagree or Android throws an error, the read fails with `android_clipboard_read_denied`.
- Reads over 48,000 UTF-8 bytes fail with `android_clipboard_read_too_large`. Copy smaller sections and read each separately.
- For a clip with items, the helper reads the first text item, including an empty string. A clip with no text item fails with `android_clipboard_read_no_text`.

**Workaround for a read without the test IME:** verify a copy flow from the app side. Trigger the app's copy action, paste into a focused text field, and read that field back with `snapshot`. This proves the app's own clipboard write, which an adb-side read never could.

## HarmonyOS: no clipboard access over HDC

HarmonyOS HDC exposes no public clipboard interface. `agent-device` can therefore neither read nor write the HarmonyOS clipboard:

- `capabilities` does not list `clipboard` on a HarmonyOS device.
- `clipboard read` and `clipboard write` fail with `UNSUPPORTED_OPERATION`.

A copy-then-paste check on HarmonyOS therefore fails silently. The long-press paste flow still runs: the tap on **Paste** lands, and the field receives whatever the device clipboard already holds. Because `agent-device` cannot set that content, the paste can insert text that an earlier manual copy left on the device. The flow reports success, and you see the mismatch only when you read the field back.

**Workaround:** put the text into the field with `fill` or `type`. Both enter text through ArkUI `uitest` and need no clipboard. To verify the app's own copy or paste UX, operate the device by hand, then read the field back with `snapshot`.

## HarmonyOS: Web and custom-drawn content can miss the accessibility tree

`snapshot` on HarmonyOS reads the ArkUI accessibility tree through `uitest`. Content that publishes no accessibility nodes has no entries in that tree: a Web component's page, and custom-drawn surfaces such as a Canvas or a game view. When such content dominates the screen, the capture comes back sparse, and a sparse capture has no usable `@refs`.

**Workaround:** capture the screen with `screenshot`, read the image, and tap by coordinates (`click 120 340`). After a navigation, run `snapshot -i` again before you use refs.
