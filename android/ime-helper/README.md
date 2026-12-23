# Android Test IME Helper

A minimal headless `InputMethodService` used as a deterministic, Unicode-safe text-entry backend
for local Android sessions. `onEvaluateInputViewShown()` returns `false` and
`onCreateInputView()` returns `null`, so activating this IME contributes zero accessibility nodes
to the UI tree -- no per-key `[group]+[text]` chrome, no clipboard/translate/voice-dictation
buttons -- unlike the real system keyboard (Gboard et al.), which pulls its visible keyboard into
the UIAutomator tree the moment a field is focused.

Text is injected through a dynamically-registered `BroadcastReceiver` carrying base64-encoded
UTF-8 Intent extras, the same `payloadBase64` convention the snapshot helper's gesture mode uses for the
same reason: `adb shell` re-tokenizes raw spaces, and base64 sidesteps that entirely. This makes
Unicode/CJK/emoji round-trip exactly, unlike `adb shell input text`, which is ASCII-only.

The helper is a service, not an instrumentation, so it cannot use the snapshot helper's
`am instrument` invocation shape. It is installed and its version
verified the same way (bundled npm-packaged dist + version-keyed manifest.json), but invoked with
`adb shell ime enable`/`ime set` (lifecycle) and `adb shell am broadcast` (text entry) instead.

## Build

```sh
VERSION="$(node -p 'require("./package.json").version')"
AGENT_DEVICE_ANDROID_HELPER=ime sh ./scripts/build-android-helper.sh "$VERSION" .tmp/android-ime-helper
```

The shared script needs its build-tools version named by `AGENT_DEVICE_ANDROID_BUILD_TOOLS`; see
the [snapshot helper's Build section](../snapshot-helper/README.md#build) for the full rule.

## Run

```sh
PACKAGE="com.callstack.agentdevice.imehelper"
SERVICE="$PACKAGE/.TestInputMethodService"
VERSION="$(node -p 'require("./package.json").version')"

adb install -r ".tmp/android-ime-helper/agent-device-android-ime-helper-$VERSION.apk"

# Record the current default IME before switching, so it can be restored exactly.
PREVIOUS_IME="$(adb shell settings get secure default_input_method)"

adb shell ime enable "$SERVICE"
adb shell ime set "$SERVICE"

# Focus a text field, then inject Unicode-safe text via base64 extras. adb shell holds
# WRITE_SECURE_SETTINGS, which the receiver requires; a third-party app cannot.
TEXT_B64="$(printf '%s' '你好世界' | base64)"
adb shell am broadcast -p "$PACKAGE" \
  -a com.callstack.agentdevice.imehelper.ACTION_INPUT_TEXT_B64 \
  --es text "$TEXT_B64"

# Clear the focused field.
adb shell am broadcast -p "$PACKAGE" -a com.callstack.agentdevice.imehelper.ACTION_CLEAR_TEXT

# Read the primary clip while this IME is active (the route Android 10+ allows for a read).
adb shell am broadcast -p "$PACKAGE" -a com.callstack.agentdevice.imehelper.ACTION_READ_CLIPBOARD_B64

# Restore the previous IME (critical -- do not skip on a real device).
adb shell ime set "$PREVIOUS_IME"
```

## Broadcast actions

The receiver is registered in the running IME process (so `getCurrentInputConnection()` is live)
but requires the **`android.permission.WRITE_SECURE_SETTINGS`** sender permission. adb shell
(uid 2000) holds that signature|privileged permission, but a co-installed third-party app cannot
be granted it, so it cannot deliver broadcasts to the receiver — the text-injection surface is
closed to other apps while the IME is active. (An earlier design used a manifest receiver with
`android:exported="false"` + explicit-component targeting, but on API 36 adb shell cannot deliver
to a non-exported component, which broke the CLI path; the permission gate is what actually works.)
The receiver bounds text length and validates base64. It catches every `Throwable` from the handler and
reports it as a rejected broadcast, so a malformed broadcast cannot crash the IME process.

- `ACTION_INPUT_TEXT_B64` (`--es text <base64 utf-8>`) -- commit decoded text at the cursor.
- `ACTION_INPUT_TEXT` (`--es text <string>`) -- commit text directly (subject to `adb shell`'s own
  tokenization; prefer the base64 variant for anything with spaces or non-ASCII).
- `ACTION_CLEAR_TEXT` -- select-all and commit an empty string.
- `ACTION_READ_CLIPBOARD_B64` -- read the primary clip as the current input method service (the
  route Android 10+ allows for a clipboard read) and return the first explicit text item as base64 on
  `data="text=<base64>"`. The helper establishes the whole route first — the selected IME through
  `DEFAULT_INPUT_METHOD`, lock state through `KeyguardManager.isDeviceLocked`, and the
  `android:read_clipboard` app-op through `AppOpsManager.checkOp`, the same gates the Android 16
  `ClipboardService` applies — because the service answers a denied read with the same `false`/null
  pair a genuinely empty clipboard produces. It runs the route check again after a negative pair:
  the device can lock, or the app-op be ignored, between the preflight and the read. It reports an
  empty clipboard only when the route held before and after and the presence check and the
  read-back agree on a null clip. A clip with no text item returns code 4 with
  `clipboard-no-text`. Every denied or indeterminate access — a missing clipboard service, an
  unknown input method setting, a locked device, a denied app-op, a presence check the read-back
  contradicts, or a framework call that threw — returns code 6 with `clipboard-denied:<cause>`;
  a confirmed IME switch returns code 7; the helper never answers a denied access with an empty
  clipboard.

Protocol `android-ime-helper-v2` makes every known action answer with an **ordered result**
(`goAsync()` + `setResult(...)`), so `am broadcast` blocks until the receiver finishes and prints
`Broadcast completed: result=<code>, data="..."`. The finite code set is all non-zero — `0` is what
the transport prints when no receiver answered, so it is never a valid ack:

| code | meaning |
| --- | --- |
| 1 | committed: `commitText` returned true — attempted dispatch, NOT final field content; or, for `ACTION_READ_CLIPBOARD_B64`, the primary-clip text on `data="text=<base64>"` |
| 2 | `commitText` returned false |
| 3 | no current input connection (no focused editor) |
| 4 | rejected payload (too large / malformed base64 / empty / unknown action) |
| 5 | protocol mismatch |
| 6 | clipboard read indeterminate: the helper could not establish what the clipboard holds (missing service, unknown IME, a locked device or denied `android:read_clipboard` app-op found before the read or by the revalidation after a negative pair, a presence check the read-back contradicts, or a denied/thrown framework access) and the data names how (`clipboard-denied:<cause>`). Never an empty clipboard — the host fails closed on this code |
| 7 | another keyboard was selected before the helper received the clipboard request or by the revalidation after a negative pair (`ime-changed`) |

Result data and log lines carry **codes and lengths only** (`utf16=<n>`), never user text — except
the clipboard read's ack, whose whole answer is the copied text. An ack proves receiver
acceptance and the attempted length/`commitText` return; editors may transform text, so final
field content stays owned by fill's single read-back. The declared per-broadcast bound is a
base64 extra of at most 64_000 chars (48_000 UTF-8 bytes decoded) — measured on-device (Pixel 7,
API 36): up to 64_000 chars are delivered and committed, and the adb-shell channel itself breaks
between 65_000 and 66_000 chars. Payloads above the bound are rejected with code 4, never
silently truncated; the host chunks larger texts on code-point boundaries below the bound. A
clipboard whose text exceeds the same bound is rejected with code 4 too, never truncated.

An optional `--es protocol android-ime-helper-v2` extra is a defensive sanity check (not a
security boundary): if present and it doesn't match, the broadcast is rejected with code 5.

## Restore hygiene

Switching the active IME is machine-global, not session-scoped. A crashed daemon that switched the
IME and never restored it leaves the device with an invisible keyboard -- on a real device, this
means the user cannot type anywhere until they manually reset their IME in Settings. The TS-side
lifecycle (`packages/platform-android/src/ime-lifecycle.ts`) persists the previously active IME to disk
before switching, restores it on session close/teardown, and best-effort restores any orphaned
switch left behind by a previous crashed daemon on startup.
