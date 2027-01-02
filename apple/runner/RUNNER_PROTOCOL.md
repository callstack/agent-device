# iOS Runner Protocol

The Apple runner speaks a small internal HTTP+JSON protocol between the TypeScript daemon and the XCUITest host. This protocol is a maintainer document, not part of the public user docs, but it should stay explicit so the TypeScript and Swift sides do not drift.

## Transport

- Endpoint: `POST /command`
- Content type: `application/json`
- Request body: one JSON command object
- Response body: one JSON envelope
- HTTP/1.1 connections persist by default. `Connection: close` ends them after the response.
- HTTP/1.0 connections persist only when the request includes `Connection: keep-alive`.
- Pipelined requests run in order. Each request repeats token, route, and length validation.
- Shutdown and framing or authentication refusals close the connection. Shutdown closes other open connections after all coalesced shutdown responses finish sending.

The daemon sends to `http://127.0.0.1:<port>/command` for simulator and macOS runners. A physical device is reached over usbmux when cabled, otherwise at its CoreDevice tunnel address; it is never dialed at this Mac's loopback.

Loopback and CoreDevice tunnel requests use the global `fetch` connection pool to reuse TCP
connections. The usbmux transport sends `Connection: close` and opens a connection per request.

### Listener binding

Simulators and macOS bind `127.0.0.1` only. A physical device listens on every interface: a cabled
device is reached through usbmux on device loopback, and a Wi-Fi-only CoreDevice device through its
tunnel address, which arrives on a `utun` interface of type `.other`.

The runner classifies each connection once it is ready (`RunnerListenerPeer.swift`): a loopback or
tunnel peer is served, and a peer on any other interface (Wi-Fi, Ethernet, cellular, a Personal
Hotspot bridge) reached the device directly and is closed before it is read.

### Listener token

The daemon mints a token (24 random bytes, base64url) for each runner launch. The session
xctestrun carries it with the port, as `AGENT_DEVICE_RUNNER_TOKEN` and `AGENT_DEVICE_RUNNER_PORT`,
in each test target's `EnvironmentVariables`: the runner process's environment, which the app under
test does not inherit. The runner refuses to start its listener without both.

Every request presents it as `X-Agent-Device-Runner-Token`, exactly once. The runner checks it, in
constant time, as soon as the request head is complete and before routing, length checks, or body
decoding. That applies to every command, including `status`, `uptime`, and `shutdown`. A missing or
wrong token answers `401` with error code `UNAUTHORIZED`.

Every response carries `X-Agent-Device-Runner-Auth: required`. The daemon refuses a reply without
it: such a runner was built before the token existed and listens without one.

### Request framing

Checked in this order once the head is complete (`RunnerHttpRequestFraming.swift`):

| Condition | Status |
| --- | --- |
| Head over 16 KiB | `431` |
| Malformed request line or header | `400` |
| Missing, duplicated, or wrong token | `401` |
| Method other than `POST` | `405` |
| Path other than `/command` | `404` |
| Any `Transfer-Encoding` | `400` |
| `Content-Length` missing or duplicated | `411` |
| `Content-Length` not plain decimal digits | `400` |
| Body over 2 MiB | `413` |

A request must arrive within 30 s, or it is answered `408`. The clock starts when the connection is
accepted, except for a loopback peer, whose clock starts at its first byte: the simulator listener
watch holds an idle loopback connection to observe the runner's lifetime. Each refusal closes only
its own connection; the listener keeps serving.

After a response, a reusable connection may idle for 30 s before it closes silently. The next
request gets a fresh 30 s arrival deadline starting at its first byte. Already-buffered requests
start that deadline when processing advances to them. The initial unused loopback listener watch
remains exempt from idle expiry. Command execution time does not consume the arrival or idle budget.

A runner reply without `X-Agent-Device-Runner-Auth: required` is session-fatal on the host: the
session is invalidated, which stops the runner, and the command is neither resent nor replayed.
Until a session has answered, every mutation is preceded by an `uptime` probe, so a runner that does
not require the token never receives one.

## Request Shape

Every request includes a `command` field. Additional fields depend on the command family.
The request vocabulary is `contracts/fixtures/runner-requests.json`: the requests production builds.

Examples:

```json
{ "command": "tap", "x": 120, "y": 240 }
```

```json
{
  "command": "snapshot",
  "interactiveOnly": true,
  "depth": 2,
  "scope": "app",
  "raw": false,
  "customActions": false
}
```

`customActions` asks the capture to name each merged element's
`UIAccessibilityCustomAction`s in a node's `actions` array. It pins the
private-AX backend (no other backend can read them) and costs one accessibility
round trip per merged element, so it is opt-in.

The pass is bounded on four axes, and every bound is disclosed through
`snapshotQuality.customActions` `{read, candidates, truncated, blocked}` rather
than silently applied:

- at most 12 elements per capture, on-screen first, stopping at the capture
  deadline — `read < candidates` means the rest were not read;
- 1s per element read, so one wedged element cannot consume the capture budget
  (a timed-out element counts as unread, never as "read, has no actions");
- at most 8 action names per element, each at most 80 characters —
  `truncated` counts elements whose list was clipped;
- one read in flight at a time. The AX call cannot be cancelled once issued, so
  the deadline frees only the caller; the call itself keeps running. All reads
  therefore share one serial queue, and while an abandoned read is still
  outstanding the pass is skipped outright (`blocked`) instead of queueing
  behind it — repeating the capture adds no work. Reads resume on their own
  once the hung call returns.

```json
{ "command": "recordStart", "outPath": "/tmp/demo.mp4", "fps": 30 }
```

```json
{ "command": "rotate", "orientation": "landscape-left" }
```

```json
{ "command": "appState", "appBundleId": "com.example.app" }
```

```json
{ "command": "backInApp", "appBundleId": "com.example.app" }
```

`backInApp` is the only back command. On iOS the runner first reads the current tree, in the same
call, for the system back button: a button with the identifier `BackButton` in the app's windows
(the lit panel's windows when a panel is booked). A floating one, such as the iPhone Duo's, is a
sibling of the navigation bar rather than inside it. The runner taps that button with a
synthesized tap only when all of these hold:

- The tree is readable.
- A candidate is a button inside a navigation bar. Only when none is, a candidate is a button
  horizontally within a bar and below it, within a third of the window height from the bar's top.
- Two reads in a row of the `BackButton` buttons by a navigation bar (the candidates), with a 0.05 s
  pause between them, agree on their labels and frames, hittable or not. A `BackButton` that is not
  by a bar is neither counted nor compared.
- One live read of those buttons then finds exactly one hittable. Its frame is in the state. The match
  places the snapshot frames at the window's screen origin, because a placed iPad window reports them
  from its own top-left.
- The bar state read by the first round and by the live read agree (below).
- A pop can show in the state: every candidate has a label, or a bar has a title.

No other button counts, whatever its label.

The state is the number of navigation bars, the labels of the candidates in tree order,
the frames of those buttons, and the title of each bar. Before the tap the runner reads one XCTest
snapshot per button and bar. After the tap one query per search root lists and snapshots all back
buttons, and one all bars, so an element that vanishes mid-pop is never retried. The frames of such a
query are compared only with each other. For a labeled button, bar titles are not evidence of a pop, because a bar can retitle itself
(a countdown) without navigating. A
candidate that has no label, such as the Duo's, cannot show a pop by its label, so its bar titles
count. The title is the bar's identifier, which UIKit sets to the title, or its label when the
identifier is empty. The state before the tap must
hold still: the bar count and, with an unlabeled button, the titles must agree between the first
round and the live read, so a title that changes on its own is never still. When such a state has no
non-empty title, the pop could not be confirmed, so nothing is tapped and the runner swipes
(`found=unprovable`). After the tap the runner reads that state again with a 0.05 s pause between
reads. A screen that refuses to close can show the bar of the screen below for up to 0.1 s, so `ok`
needs two reads: one that shows a pop, and the next readable one, which starts at least 0.15 s later
and shows a pop too. Only these changes from the state read before the tap show a pop: the number of bars,
the number of `BackButton` buttons (such as none at the root), a `BackButton` label, or, for an
unlabeled button, a bar title. Each read takes the `BackButton` buttons first. When the candidates'
labels before the tap are not a subsequence of every `BackButton` label in tree order, no bars can
keep them, so the read shows the pop without a bar query, and a bar read that would fail or hang
cannot turn it into `BACK_SWIPE_UNVERIFIED`.
When only a bar title changed under a labeled button, the read is never evidence of a pop. The
runner answers `BACK_SWIPE_UNVERIFIED` with `barTitleBefore` and `barTitleAfter`, and the message names
both. They are the text the first changed bar shows, before the tap and in the last readable read after
it, also when a later query hangs. Both keys are absent when the bar did not show one title in each read. Under
`backButtonDisplayMode = .minimal` on iOS 27, every back button reads "Back", so a pop between two
pushed screens changes nothing else. A screen that refuses to close and retitles itself reads the
same. The daemon publishes both titles in `details`.
Frames are left out after the tap, because a tap that navigates nowhere can still move the button
(a large-title collapse, a bar button that appears). A pop that keeps the same `BackButton` labels
and bar count answers `BACK_SWIPE_UNVERIFIED`; so can a pop on a back button whose title
updates itself, misread as a navigation. Under an unlabeled button the same misread applies to a bar that retitles itself:
after the tap, two reads in a row with a changed title answer `ok`. No change, or reads that fail, answer `BACK_SWIPE_UNVERIFIED`; a delivered tap is
never followed by the swipe. Before and after the tap, reads start for up to 1 s each, checked
before each button's and each bar's snapshot before the tap, and before each query after it; the live read before the tap counts as a read of
its own. A query in flight finishes or ends at XCTest's own query timeout.
After the tap, when the reads in the 1 s neither confirmed a pop nor hung, the runner starts one more
read after the 1 s, with no deadline of its own. A pop that this read shows answers `ok` alone, because
the screen has had the 1 s to settle. That read can also fail, which answers `BACK_SWIPE_UNVERIFIED`
even after an earlier read showed a pop, or hang, which ends at XCTest's own query timeout and also
answers `BACK_SWIPE_UNVERIFIED`. A read in flight can run well past the 1 s.

Every bar read holds its XCTest issues. A held issue means the read proved nothing. A hung query
("Timed out while evaluating UI query"), recorded or returned as an error, is recorded again, and no further query follows it: before
the tap the runner answers `BACK_SWIPE_NOT_DISPATCHED` with nothing sent, and after it
`BACK_SWIPE_UNVERIFIED`.

The runner swipes instead when no tap was sent:

- The tree read is skipped: the window resolution marked the tree unreadable, accessibility is
  unavailable, or the XCTest snapshot channel is penalized for the app.
- The read fails or XCTest rejects one of its queries.
- No `BackButton` is found, no `BackButton` is hittable, or two or more are (such as a sheet over a
  stack), or the hittable one is not by a navigation bar, or a `BackButton` has no label and no bar
  has a title.
- The back buttons or the bar state do not hold still within 1 s.
- The synthesized tap is refused before anything is sent.

A tap whose outcome is unknown after it may have been sent throws, and neither the bar check nor
the swipe follows. The swipe verifies a change of the app's screen. When XCTest cannot resolve the
app's window, it samples the sole screen only on an iPhone, or on an iPad while the app provably
fills its screen; otherwise it refuses with `APP_SCREEN_UNRESOLVED`. Its failure codes are:

| Code | When | Sent |
| --- | --- | --- |
| `APP_SCREEN_WINDOW_UNRESOLVED`, `APP_SCREEN_UNRESOLVED`, `APP_SCREEN_CAPTURE_UNRENDERABLE`, `APP_SCREEN_OFF_LIT_PANEL` | The screen could not be sampled before the swipe. | Nothing |
| `BACK_SWIPE_NOT_DISPATCHED` | The swipe was refused before any touch went down, the app is in a resizable window that does not fill the screen on iPadOS 26 or later (below), an XCTest query on the navigation bar hung before the tap or on the app's window card before the swipe, or the platform has no back command (visionOS; the daemon refuses it first). | Nothing |
| `BACK_SWIPE_NO_CHANGE` | The swipe was sent and the sampled grid (48×96 grayscale cells, with the top 7 rows always left out; in portrait they hold the status bar and Dynamic Island, and in landscape the iPhone status bar is hidden and the Dynamic Island sits at a side edge, outside those rows) changed in at most 1% of the remaining cells by more than 24 of 256 levels. | The swipe |
| `BACK_SWIPE_UNVERIFIED` | The swipe may have run, or the back button was tapped and the bar's back buttons did not change within 1 s or on one more read after it or a query on it hung; the outcome is unknown. | Possibly the swipe, or the tap |

A `BACK_SWIPE_NO_CHANGE` error can carry `dismissControls`, an array of `{ "label": "Close", "identifier": "…", "pressBy": "label" }`.
The `identifier` key is absent when the control has none.
`pressBy` is `label` when the label is the dismiss name, and `identifier` when only the identifier is.
The runner fills it after the swipe. It lists buttons of the window the swipe resolved (every search root when none resolved) and checks uniqueness against the buttons of every search root.
That read runs only on this refusal and only when the tree is readable.
Its snapshots start for up to 1 s.
An entry is a hittable button whose snapshot frame has its center in the window's top band, which is 22% of the window height, at least 96 pt and at most 180 pt.
Its label or identifier must be `back`, `close`, `cancel`, `xmark`, or an `xmark.` icon name, in any letter case.
A `BackButton` is never listed.
A button whose `pressBy` attribute another button shares, compared as the selector engine does (trimmed, lowercased, whitespace collapsed), is not listed, because a selector would match both.
The runner reads hittability only for the buttons that pass the other checks.
The runner never presses these controls.
With no entry, or when the read fails or hangs, the key is absent.
The daemon publishes the list as `details.dismissControls` and adds a selector to each entry: `role=button label="…"` or `role=button id="…"`. The `role=button` term limits the match to button elements, the set the runner checked.

On iPadOS 26 and later the runner sends no swipe in a window that does not fill the screen when
SpringBoard's `card:` element for it has the same frame. On an iPadOS 26.5 simulator the edges of such
a window are resize handles: the swipe resizes the window, and the app never gets it. An iPhone-only
app under Full-Screen Apps gets the swipe; its card fills the screen. When the card cannot be read,
the swipe is sent; when its query hangs, nothing is sent.

The swipe is first resolved up to its contact. Then the settle window is a run of samples, with a
0.05 s pause between captures plus each capture's own time, that agree for the still span: a contact
allowance, a 0.25 s margin, and the slowest capture seen while settling, about 0.55 s on a simulator.
The margin keeps a screen that repaints itself about every 0.5 s from looking still, so its next
repaint is not read as the swipe's effect; it does not depend on the 0.1 s wait before the sample
after the swipe. A slow host therefore settles for longer. The last sample of that run is the one the change is measured from, and the
swipe follows it at once:

| Platform | Resolved before settling | Left in the gap | Contact allowance |
| --- | --- | --- | --- |
| Simulator | the edge-touch plan, its display, and the HID touchscreen sender | the 100 ms edge contact | 0.2 s |
| Device | the synthesized fling plan (2 pt inside the leading edge to 0.9 of the width, no hold), with every tree and window read it needs | the 200 ms fling | 0.4 s |

On both, every tree and window read happens during that preparation, before the first sample.

Settling samples for at most 2 s, plus the capture in flight. On a slow host the budget grows to the first capture, the still span, and one more pause and capture, so a still screen settles instead of always answering `BACK_SWIPE_UNVERIFIED`. A still screen usually settles after
5 samples, about 0.6 s on a local simulator with 0.1 s captures; with the 0.4 s captures measured
on one physical iPhone (iPhone 17 Pro, iOS 27.0.1;
https://github.com/callstack/agent-device/pull/4460#issuecomment-6828546541) the still span is 1.05 s.

Only a change from the last sample to the sample taken 0.1 s after the swipe counts, and only when the time
between those two does not exceed the time the screen had been still; otherwise the result is
`BACK_SWIPE_UNVERIFIED`. Then the swipe may or may not have navigated: run `snapshot` to see the
current screen before acting again. A screen that animates on its own more slowly than the settle
window can still be misread as a back navigation; any finite window has that limit, so also run
`snapshot` after `back` on a screen with auto-advancing content.

Each iOS back whose window context resolved logs one `AGENT_DEVICE_RUNNER_BACK_NAVIGATION_BAR_BUTTON`
line on every exit of the button path, a thrown tap included, with `found` (`skipped`,
`unreadable`, `hung`, `moving`, `no`, `ambiguous`, `unprovable`, or `yes`), `pressed`, `confirmed` (`yes`, `no`,
`hung`, or `-` before a tap), `lookupMs` (`0` when the read was
skipped), `confirmMs`, and `poppedBy` (`buttons` when the back buttons alone confirmed the pop, `bars`
when the bar state confirmed it, or `-` when no pop was confirmed). Each swipe logs one runner line, `AGENT_DEVICE_RUNNER_BACK_SWIPE_VERIFICATION`, on every exit, with its
`outcome` (`performed`, `refused`, `unconfirmed`, or `error` for a thrown failure), `code`, `changed`, `stableMs`, `justBeforeToAfterMs`, `gestureMs`, `maxCaptureMs`,
`settleSamples`, and `settled`.

The `backSystem` command was removed (#4460). This protocol carries no version: the daemon and the runner are built from the same
agent-device version, and a configured `iosXctestrunFile` must be too, so no peer still sends it.

`appState` answers `data.applicationState` with the named app's `XCUIApplication.State` by name
(`runningForeground`, `runningBackground`, `runningBackgroundSuspended`, `notRunning`, `unknown`).
It is a lifecycle read, so the activation preflight is skipped and the state reported is the one
the app is in, not the one a repair would leave.

With `simulatorFieldEdits: true`, the runner edits the field directly when all of these are true before the first edit:

- The simulator runs iOS 27.1 or later.
- The replacement is 1 to 64 UTF-16 units, has no control characters and no typing delay. Joined emoji contain a format character that counts as one.
- The target is a `textField` with an identifier and keyboard focus.
- The field is empty or its text is readable. Neither the old nor the new text equals the placeholder.
- The focused AX element binds to the XCTest snapshot by process, element hash and element ID.
- If the field has text, it keeps a selection of all of it. A field that forces the caret to the end does not.

If one is false, the runner keeps the normal route. If one of the last two is false, `runner.log` has
`route=simulator-field-edits outcome=unavailable` and the reason. After the first edit the route does not change.
A replacement whose synthesized clear fell back also keeps the normal route.

This route sends no key and needs no keyboard HID service. Right before typing, the runner checks that the bound
element still shows the old text, empty or not, and selects it. The first `insertText:` replaces it. If the check or
the selection fails, the runner reads the original field again. The normal route continues only if that field still
has keyboard focus. Otherwise the runner returns `TEXT_INPUT_CLEAR_NOT_OBSERVED` and edits nothing.
The runner checks the original responder before each grapheme and calls `insertText:` on it.
It waits 20 ms after each one, because SwiftUI drops `onChange(of:)` calls when two edits share a frame.
It keeps the warmup read and replacement verification, which compares the result with the old text. If old text can
be left in the field, the runner returns `TEXT_ENTRY_MISMATCH`. One exception: if the old text has letters or digits
and the result has exactly those of the request, only separators differ, as in `(555) 010-0199`. That result is unconfirmed.

By default on an iOS Simulator, `fill` chooses how to clear a readable, non-empty field on the first pass.
If the field reports keyboard focus, the runner prepares the simulator keyboard HID service for Delete.
If preparation fails before any key is sent, the runner uses XCTest for every pass.
Both routes require the field to retain focus. If the field disappears or loses focus before the first
replacement character, the runner returns `TEXT_INPUT_CLEAR_NOT_OBSERVED` and sends no more keys.
A failed HID dispatch also stops
the clear without retrying through XCTest. If typing already started, a loss of focus before the next
post or a stopped append repair returns `TEXT_INPUT_COMMIT_NOT_OBSERVED`.
Physical devices and simulator fields that did not report
focus on the first pass use XCTest without this focus requirement. An empty field gets no clear key.

When the first read after a HID Delete still shows the previous value, the read repeats every
`TextEntryTiming.pollInterval` until the value changes, for at most `TextEntryTiming.hidClearObservationWindow` (0.25 s) after that first read
returns. The app handles the key 40–70 ms after its dispatch returns on an iPhone 17 simulator (iOS 27.0).

The current command names and per-command traits are defined in:

- `RunnerCommand` in [`../../packages/apple-runner/src/runner-contract.ts`](../../packages/apple-runner/src/runner-contract.ts)
- `RUNNER_COMMAND_TRAITS` in [`../../packages/apple-runner/src/runner-command-traits.ts`](../../packages/apple-runner/src/runner-command-traits.ts)
- `CommandType` in [`AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+Models.swift`](AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+Models.swift)

## Response Shape

Successful and failed responses use the same top-level envelope:

```json
{
  "ok": true,
  "data": {
    "message": "ok"
  }
}
```

```json
{
  "ok": false,
  "error": {
    "code": "KEYBOARD_DISMISS_UNAVAILABLE",
    "message": "The Apple runner cannot dismiss this keyboard automatically"
  }
}
```

When the software keyboard is visible, `keyboard dismiss` returns `KEYBOARD_DISMISS_UNAVAILABLE`.
The host maps it to `UNSUPPORTED_OPERATION` with `details.reason: "keyboard_dismiss_unavailable"`
and `details.dispatched: "no"`. When the keyboard state is unreadable, `keyboard status` and
`keyboard dismiss` return `OBSERVATION_UNAVAILABLE`.

When the runner recognizes a visible Return key's accessibility identifier, `keyboard status`
returns its action and available localized label. A visible keyboard with a label-only Return key
returns `unknown` and omits the label.

When the runner cannot confirm that Return reached the focused input, `keyboard enter` returns
`KEYBOARD_RETURN_UNAVAILABLE`. The host reports `details.dispatched: "unknown"` because the
event may have reached the app.

`HARDWARE_CONTROL_UNAVAILABLE` is a press the runner answers that its target cannot
perform. The runner emits it for the Action Button on an iPhone or iPad model that has none, for a
volume press on a simulator, and for a Siri Remote press off tvOS. Runtime admission refuses the last
two before the runner is asked, so through the daemon only the Action Button case reaches a caller.
`IN_APP_BACK_CONTROL_UNAVAILABLE` is macOS `back` finding no in-app back control in the app's tree. The
last two press nothing. The host maps each to the code its command already refused with
(the first two to `UNSUPPORTED_OPERATION`, the macOS back refusal to the `COMMAND_FAILED` a code-less
reply produced) and publishes its `details.reason`.

`lockScreen` and `unlockScreen` answer only once SpringBoard's `com.apple.springboard.lockstate`
reports the requested state; a lock also waits for the lock screen's date view or cover sheet
window, and an unlock for `com.apple.springboard.hasBlankedScreen` to report the screen on. A swipe
on a dark screen unlocks SpringBoard but leaves the screen off, so `unlockScreen` wakes a dark
screen with the lock button before it swipes. On a dark screen that is still unlocked, the lock
button can wake the screen instead of locking it, so `lockScreen` wakes it first and presses again
only if it is still unlocked. The verification window starts after the lock button press or the unlock swipe returns,
and the runner reads the state once more after its last wait. `LOCK_SCREEN_UNVERIFIED` means the
state did not change in time, and `LOCK_SCREEN_SECURE` means the unlock swipe raised a passcode
prompt, which the runner leaves unanswered. Either can follow a dispatch, so the host reports
`details.dispatched: "unknown"` with `details.reason` `lock-screen-unverified` or
`lock-screen-secure`. A runtime without XCUIDevice's lock button answers
`HARDWARE_CONTROL_UNAVAILABLE` before pressing anything.

An `alert` request with `action` `accept` or `dismiss` can carry `text`, the exact label of the
button to activate. Without it, the runner ranks English labels only. With `text`, the runner looks only
at the platform's system-modal host's own blocking system alert — SpringBoard on iOS, iPadOS, and
visionOS, PineBoard on tvOS, and no probe at all where a platform names no host (macOS, watchOS) —
never at an app's alert, and refuses a modal mirrored
from a remote host as `ALERT_UNRESOLVED`. It matches the alert's enabled buttons before it checks
hittability. On tvOS the activation presses select only while the chosen button holds focus, and
refuses otherwise: tvOS has no coordinate tap. When no button ranks or carries the label, the runner returns
`ALERT_BUTTON_NOT_FOUND`. When several buttons rank equally or carry the label, it returns
`ALERT_BUTTON_AMBIGUOUS`. Both refusals activate nothing and carry `alertTitle` and `alertButtons`,
the labels of the alert's enabled buttons. The host publishes them as `details.alertTitle` and
`details.alertButtons` with `details.reason` `alert_button_not_found` or `alert_button_ambiguous`
and `details.dispatched: "no"`. A lifecycle status of such a refusal carries them as
`lifecycleErrorAlertTitle` and `lifecycleErrorAlertButtons`.

On an iOS replacement `fill` whose settled value does not match the request, `TEXT_ENTRY_MISMATCH` carries `actual`, the value the field holds. `actual` is absent when the field cannot be read or still shows its placeholder string. The host publishes it as `details.actual`, scrubbed by transport diagnostics and replaced with `${VAR}` or `[REDACTED]` for sensitive fills. A lifecycle status of such a failure carries it as `lifecycleErrorActual`.

At the handoff to the tap event, after the destination is prepared, the runner reads the alert
again. When its title, content or buttons changed, when the chosen button is gone, disabled,
relabeled, not hittable or moved, or when a `text` label no longer names exactly that one enabled
button, it returns `ALERT_BUTTON_NOT_FOUND` and sends no event. After a tap with `text`, only a gone
alert is a success; changed content returns `ALERT_CONFIRMATION_UNAVAILABLE`. The host retries a
labeled `accept` or `dismiss` only while no alert is found, never after `ALERT_UNRESOLVED`.

A pre-activation failure such as an exhausted deadline, an unreadable presentation, or an
unsupported activation reports `ALERT_NOT_ACTIVATED`; no button was pressed.
`ALERT_BUTTON_NOT_FOUND` and `ALERT_BUTTON_AMBIGUOUS` also end before the press and keep their own
codes. After the one activation, an exhausted deadline reports `ALERT_DEADLINE_EXCEEDED` and an
unreadable presentation reports `ALERT_CONFIRMATION_UNAVAILABLE`; both codes come with
`dispatched: unknown` and `details.reason: alert-window-expired`.

An `alert` `get` marks the system-modal host's `Open in “<App>”?` launch confirmation with
`launchConfirmationPrompt: true`, and marks it only when the alert's title and both buttons are
exactly one language's open and cancel wording — an app alert that only resembles it is never
marked. `open` answers a marked confirmation with `accept` and `launchConfirmationOnly: true` only
when the launch URL's scheme belongs to the session app; a URL another app owns fails the open and
leaves the prompt for the caller.
The runner then presses the confirmation's open button by its label in the simulator's language.
It reads the alert again just before the tap. When the alert is not the marked confirmation, for
example a permission prompt that replaced it, it returns `ALERT_NOT_LAUNCH_CONFIRMATION` and taps
nothing.

`data` is command-specific. Common fields include snapshot nodes, text lookup results, gesture timing, visibility metadata, and screenshot or recording output details.

The runner can set `snapshotQuality.reasonCode` to `ax-rejected`, `sparse-tree`, `budget`,
`no-nodes`, `capture-failed`, `presentation-failed`, `deferred`, or `requested-backend`.
The host router adds `bridge-fallback` when it routes a simulator capture to the runner
because the AX bridge cannot serve it, a system surface is presented, or its host is still present.
The router adds this code only to a `healthy` verdict without a reason code.
It leaves the quality state unchanged.

Capture-plan snapshots carry `snapshotViewport`, the acquisition's declared viewport evidence.
Its shape is `{kind: "reported" | "derived", rect: {x, y, width, height}}` or
`{kind: "missing", reason: "not-provided" | "invalid"}`.
`derived` and `missing` establish no screen origin.
A root box used to validate presented nodes does not upgrade this evidence.

A synthesized tap, long press, scroll or planned gesture reports how far it got.
On iOS, the CLI `swipe` runs as a planned fling through a synthesized drag.
For XCTest, the dispatch boundary is handing the event record to XCTest.
For simulator HID scrolls, the boundary is touch-down.
Before that boundary, a synthesis failure, unavailable HID service or unresolved gesture window or display
reports `SYNTHESIZED_GESTURE_NOT_DISPATCHED`. Other refusals keep `UNSUPPORTED_OPERATION`.
After that boundary, a failure reports `SYNTHESIZED_GESTURE_OUTCOME_UNKNOWN` because delivery is uncertain.
The runner never retries a failed HID scroll through XCTest or replaces failed synthesis with a coordinate gesture. A sequence long-press step reports the same two codes as the step's `errorCode`. The runner does not
report a dispatch for the whole sequence: the daemon derives it from the step code when
`completedSteps` is 0, and reports `dispatched: unknown` once an earlier step completed.

## Maintenance Rules

- Treat the TypeScript and Swift wire models as a single contract.
- When adding, removing, or renaming a command, update the protocol fixtures/tests in the same change.
- Keep this file focused on the actual wire shape rather than implementation details of command execution.

## Recovery, Busy State, and Error Codes

These behaviors are owned by code. This section only says where each one is declared; read the
declaration for the current rules.

- **Command ids and `status` recovery.** The daemon attaches a `commandId` with `withRunnerCommandId`
  ([`runner-contract.ts`](../../packages/apple-runner/src/runner-contract.ts)). The runner records commands in
  `RunnerCommandJournal` ([`RunnerTests+CommandJournal.swift`](AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+CommandJournal.swift)) and
  answers the `status` command in `executeStatus`
  ([`RunnerTests+CommandDispatch.swift`](AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+CommandDispatch.swift)). The daemon's recovery
  decisions live in [`runner-command-recovery.ts`](../../packages/apple-runner/src/runner-command-recovery.ts).
- **`runnerMainThreadBusy`.** The runner stamps successful responses with `stampingCurrentMainThreadBusy`
  ([`RunnerTests+Models.swift`](AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+Models.swift)) from `currentMainThreadBusyState()`
  ([`RunnerTests+MainThreadWork.swift`](AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+MainThreadWork.swift)), applied in `jsonResponse`
  ([`RunnerTests+Transport.swift`](AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+Transport.swift)). The daemon reads the stamp in [`runner-session.ts`](../../packages/apple-runner/src/runner-session.ts).
- **`runnerFatal`.** A field of the response data (`runnerFatal` in
  [`RunnerTests+Models.swift`](AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+Models.swift)); for example, a sparse snapshot payload in
  [`RunnerTests+Snapshot.swift`](AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+Snapshot.swift) sets it. The daemon reads it in
  `resolveRunnerFatalReason` ([`runner-session.ts`](../../packages/apple-runner/src/runner-session.ts)).
- **Runner error codes** (for example `RUNNER_BUSY`, `RUNNER_WEDGED`, `MAIN_THREAD_TIMEOUT`). On the runner
  side, `RunnerWireErrorCode` and `RunnerPassThroughErrorCode` ([`RunnerErrorCodes.swift`](AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerErrorCodes.swift))
  hold the wire codes. `pnpm generate:runner-error-codes` writes that file from `RUNNER_ERROR_CODES` and
  `RUNNER_PASS_THROUGH_CODES` in [`runner-error-codes.ts`](../../packages/apple-runner/src/runner-error-codes.ts). To add a code, edit the TypeScript declaration and run the generator.
  `RUNNER_BUSY` and `RUNNER_WEDGED` come from the busy gate in
  [`RunnerTests+CommandDispatch.swift`](AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+CommandDispatch.swift), and `MAIN_THREAD_TIMEOUT` from
  the main-thread watchdog in [`RunnerTests+Transport.swift`](AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+Transport.swift). The daemon
  classifies a runner-reported code in `classifyRunnerReportedError`
  ([`runner-contract.ts`](../../packages/apple-runner/src/runner-contract.ts)): codes whose `RUNNER_ERROR_CODES` row is `diagnosticOnly`
  arrive as `COMMAND_FAILED` with `details.runnerErrorCode`, unless their row names the wire code the
  caller already reads that family under. Other codes pass through as typed codes. A code whose row
  (`runnerErrorCodeRow`) names a `reason` also publishes `details.reason`, so a caller never reads the
  refusal off `message`. How the daemon reacts to a failure (retry, resend, session-fatal) is declared in
  `RUNNER_ERROR_RULES` and the helpers beside it
  ([`runner-error-classification.ts`](../../packages/apple-runner/src/runner-error-classification.ts)).
