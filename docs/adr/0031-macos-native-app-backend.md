# ADR 0031: macOS Native App Backend — Accessibility Actions Beside XCTest

## Status

Accepted (2026-10-03). Native is opt-in; XCTest remains the default app-session backend.
Pointer event delivery was measured again on 2026-10-05 and 2026-10-26 (#3213).
Electron, Catalyst, and wheel delivery with window fields remain unmeasured.
`AXShowMenu` was measured on SwiftUI only; AppKit, Electron, and Catalyst menus remain unmeasured.

## Rules at a glance

1. `AGENT_DEVICE_MACOS_APP_BACKEND` selects `xctest` (default) or `native` for macOS `app` sessions.
   `readMacOsAppBackend` reads this daemon setting once for the Apple runtime owner's first macOS device and once per macOS interactor.
   Other Apple devices never read it.
   Unknown values fail macOS sessions with `INVALID_ARGS`, without silent fallback.
   A macOS request from a local shell that names another backend fails with `macos-app-backend-mismatch` before it reaches the device; see Backend admission.
2. `macOsSurfaceBackend(surface, appBackend)` in `packages/contracts/src/session-surface.ts` owns the single routing decision.
   With `native`, the `app` surface is helper-routed exactly like `frontmost-app`, `desktop`, and `menubar`.
3. A native daemon never starts XCTest on macOS.
   For every macOS session, `macOsNativeBackendFacts` refuses every runner-only operation at admission:
   - Recording.
   - `prepare`.
   - `back`.
   - Press and hold.
   - Gestures and their viewport.
   Refusal uses `UNSUPPORTED_OPERATION` with `reason: 'unsupported-device-backend'`, as the physical-iOS XCTest backend does.
   `macOsNativeAppInteractor` is assembled member by member, so no runner-backed member reaches it.
   Actions without a named app are refused instead of sent to the runner.
4. Pointer actions use only accessibility: `AXPress`, `AXShowMenu`, focus, value, selected text, or scroll bar value.
   Admission refuses press and hold.
   Before helper execution, the interactor refuses double clicks; admission refuses middle clicks on macOS.
   A secondary click performs `AXShowMenu` and succeeds only when a new menu window of the app appears.
   The helper refuses press/fill without a pressable element, a secondary click without a menu owner, and scroll without a settable scroll bar.
   It supplies `helperReason` under the same `reason`.
   `contracts/fixtures/macos-native-helper-outcomes.json` pins this vocabulary.
   Only keyboard text falls back to events posted to the app process.
5. Before traversal, snapshots enable Chromium session-app accessibility through `AXManualAccessibility`, or `AXEnhancedUserInterface` if necessary.
   A shipped `chrome_100_percent.pak` identifies these apps.
   Only the snapshot that enables the tree waits for it, for at most 1 s.
   If the tree does not populate, the snapshot adds a warning.
   The tree remains enabled for the app lifetime, as with any assistive client.
   App-surface traversal walks at most 48 levels deep and reports deeper trees as truncated.
   Other helper surfaces retain 12 levels.
6. Screenshots capture only the session app's front window through ScreenCaptureKit.

7. A native `app` open of a named app binds that app as a device of its own ([ADR 0035](0035-macos-app-devices.md)).
8. An app device opens its app in the background; XCTest opens activate the named app.
   `open --surface frontmost-app` takes no app target and opens the app already frontmost with activation enabled.
   The backend selects this behavior without an activation flag.
   An open with a target returns the initial snapshot; `--no-snapshot` opts out. Neither changes activation.

## Context

XCTest drives a macOS app through XCUIApplication and puts the host in Automation Mode.
Automation Mode shows a system overlay.
The runner moves the shared pointer.
The macOS helper already reads accessibility trees for helper surfaces with the same session snapshot vocabulary.
It can therefore serve an app session without a test session while the app remains behind the user's windows.

## Decision details

**Backend admission.**
A local client sends the value from its own shell in `meta.macOsAppBackend`.
If the value differs from the daemon value, a request that reaches a macOS device fails with `macos-app-backend-mismatch` and `details.dispatched: no` before the daemon binds or acts on that device.
When the client sends a value, an unknown value on either side fails the same way with `macos-app-backend-invalid`.
`capabilities` reports both refusals instead of treating them as missing runtime facts.
A client that leaves the variable unset or blank uses the daemon value.
A value that is not a non-blank string also names no backend.
A client does not send the value to a remote daemon, and the remote HTTP surface removes it.
On macOS hosts the daemon publishes its value in `daemon.json` for `daemon status`.

**Open activation.**
An app device opens its app with `open -g`, including under a `macos-app` lease.
A link alone opens in the app device's own app.
Other surfaces and a link-only open keep whole-Mac launch behavior.
The backend opt-in supplies the activation choice accepted in [#3338](https://github.com/callstack/agent-device/issues/3338).

**Pointer delivery.**
Initial `CGEventPostToPid` measurements used Calculator (SwiftUI) without window fields.
Mouse events were dropped in foreground and background.
Wheel events were dropped in background.
Every post still reported success.

A second background measurement used AppKit, SwiftUI, and WKWebView fixtures (#3213).
Window fields, not the API choice, determined delivery.
The target window number occupied event field 51.
Either field 58 or window-local `CGEventSetWindowLocation` supplied the remaining context.
Public `CGEventPostToPid` delivered clicks, double-clicks with field 1 click state, and secondary clicks to all three fixtures.
All 54 of 54 cases succeeded without app activation or frontmost-app change.
On macOS 27.0 (26A428), field 58 no longer replaced the window-local location for a SwiftUI fixture.
Only the unexported CoreGraphics setter `CGEventSetWindowLocation` delivered there (`docs/evidence/macos-native-context-menu-2026-10-26.md`).
Fields 51 and 58 are undocumented.
Drags and WKWebView button clicks arrived only after private focus-without-raise activation.
Calculator and Electron accepted background keyboard events.

A dropped post still reports success.
An unverified event fallback would therefore report success when no action occurred.
Pointer actions have no event fallback until an event path verifies its outcome.

**Secondary click.**
The helper performs `AXShowMenu` on the nearest element up the hit chain (at most 32 levels) that offers it.
Unlike a press, the walk crosses containers, which can own a menu, as AppKit consults each superview.
The walk stops at the window and at an open menu, so a secondary click on an open menu's item does not reopen its owner's menu.
Parity with a real click outside SwiftUI is unmeasured; an `NSTableView` menu may report no clicked row.
In the measured SwiftUI app, the app tracks the open menu and does not answer the action (`kAXErrorCannotComplete`).
So the reply is abandoned after 0.5 s, and a new app-owned `kCGPopUpMenuWindowLevel` window within 1 s decides success.
Otherwise the click fails with `context-menu-not-observed`.
If the window list cannot be read before the action, or no read succeeds during the wait, the click fails with `window-list-unreadable` instead.
The open menu is in the owner's subtree, so a snapshot shows its items and a press picks one.
Measurements: `docs/evidence/macos-native-context-menu-2026-10-26.md`.

**Target resolution.**
The helper acts only inside the session app's own on-screen windows, including menus and sheets.
It never acts on the app menu bar.
The Apple menu affects the complete Mac through Sleep, Lock Screen, and Recent Items.
Other points are refused with `no-accessible-target`.
The helper hit-tests only the session app.
Other apps' overlaid windows do not answer.
It traverses at most four ancestors for a text input or pressable control role.

Chromium hit tests return wrapper groups that all claim `AXPress`.
If the chain names no control, the helper selects the smallest such element whose frame contains the point.
The search covers only the hit window.
If the hit names no window, it uses the app's front on-screen window.
A group is pressed only if no control contains the point.
If the window has an accessibility title, the response reports it as `windowTitle`.
This resolves the same point computed from the snapshot node.
Daemon dispatch paths and their ADR 0011 guarantees remain unchanged.

**Pointer dispatch, not element identity.**
Daemon dispatch uses points on every platform.
ADR 0011 occlusion, offscreen, and parent-owned touch-point guarantees apply to that point.
Element identity would create a new dispatch path with its own guarantee row.
An `AXUIElement` cannot outlive the one-shot helper that resolves it.
An identity would therefore be a tree path resolved again against a possibly changed tree.

**Ghost cursor.**
Each helper action draws a separate pointer.
It moves to the target from a short fixed offset and pulses on delivery.
A person can follow the agent without losing the real pointer.
This costs approximately 0.3 s per action and retains no state between helper processes.
A persistent pointer would require a long-lived helper.
`AGENT_DEVICE_MACOS_GHOST_CURSOR=0` disables the ghost cursor.

## Rejected alternatives

- **Overload the initial-snapshot option to activate the app.**
  Callers use it to request or skip the initial snapshot.
  Replay sets it on every recorded open, so overloading it would also change replay defaults.
- **Add a dedicated activation flag.**
  The backend already selects the supported background app path.
  A flag would introduce another choice without supplying a background interaction path for XCTest.
- **Suppress Automation Mode.**
  `automationmodetool` removes the authentication prompt, not the overlay.
  The runner still controls the pointer.
- **Secondary click through posted pointer events.**
  On macOS 27 it needs the unexported `CGEventSetWindowLocation`, and a dropped post still reports success.
  `AXShowMenu` has an observable outcome, the menu window.
- **Private SkyLight events through `SLEventPostToPid` or focus-without-raise.**
  `SLEventPostToPid` delivered no additional events beyond public `CGEventPostToPid` with the same fields (#3213).
  Focus-without-raise through `SLPSPostEventRecordTo` made the target AppKit-active while the frontmost app retained user keystrokes.
  Only this approach delivered drags to the fixture.
  However, the private API can break in any macOS release.
- **Native by default.**
  Accessibility cannot express drags, holds, or double-clicks.
  Apps with sparse accessibility trees still require the runner.
  Defaults change only with coverage evidence across app frameworks.
