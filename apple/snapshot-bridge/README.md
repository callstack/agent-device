# Simulator AX bridge

This directory contains the small private accessibility reader used by the
Apple platform acquisition facet. The framed server lives in
`SnapshotBridge.m`; request validation lives in `SnapshotBridgeRequest.m`;
private runtime binding lives in `SnapshotBridgeRuntime.m`. It is compiled for the iOS Simulator on first use
and is never downloaded, pre-signed, or built by npm installation. It serves
iPhone and iPad Simulators, which both run the iOS Simulator runtime (#3844).

The guest process uses the `XCTAccessibilityFramework` remote-access client
from the simulator runtime and the `userTestingSnapshotForElement:options:error:`
snapshot API. Requests and responses are length-prefixed JSON frames:

```text
uint32 big-endian byte length
UTF-8 JSON object
```

The host owns all target identity, bounds, deadlines, and lifecycle decisions.
A successful response carries only a bounded raw tree, the target pid and its
start time, truncation, and protocol/source versions. A refusal carries the target pid, a
typed error kind and code, and, for a running surface host, the
`surfaceHostExecutable` it found. It does not expose an HTTP route or a public
CLI surface.

The private API is intentionally pinned to the idb v1.5.2-compatible shape.
See `LICENSE.idb` for attribution.

## Why Objective-C

The selected #2192 mechanism was idb v1.5.2's Objective-C
`SimulatorFrameworkBridge`; the Python used during the spike was only a client
for exercising that guest reader. This bridge keeps the proven native boundary
and removes the Python/idb client dependency.

Objective-C is the narrowest implementation for this private runtime adapter:
it resolves unavailable classes and functions with `dlopen`, `dlsym`, and the
Objective-C runtime, invokes dynamically discovered selectors, and contains
`NSException` failures. A Swift implementation would still require an
Objective-C shim for those operations, adding another native boundary. Keeping
the guest in Objective-C also allows direct lazy compilation with `clang`
without an Xcode project or Swift module for private headers.

## XCTest frameworks that the bridge loads

The guest process starts no XCTest session, no test bundle, and no `xcodebuild`.
The default guest loads two private frameworks that ship with Xcode's test tooling:

| Framework | Loaded by | Use |
| --- | --- | --- |
| `XCTAutomationSupport` | `dlopen` in `SnapshotBridgeRuntime.m` | `XCTAccessibilityFramework`, `XCAccessibilityElement`, `XCTDefaultSnapshotParameters`, and the attribute name table |
| `XCTestSupport` | hard link dependency of `XCTAutomationSupport` | not called by the bridge |

`XCTAutomationSupport` also has weak links to the system frameworks `AutomationMode`, `DTXConnectionServices`, and `AccessibilityAudit`.
Neither framework links `XCTest`, `XCTestCore`, `XCUIAutomation`, or `Testing`.
This list comes from the `otool -L` load commands of Xcode 27.1 (27A9275), not from the image list of a running bridge.
The bridge also sets `AXSettings.automationEnabled` in the simulator, because the primary app reads empty without it.
`apple/simulator-framebuffer` (`CoreSimulator`) and `apple/fold-helper` (`CoreMotion`, `QuartzCore`, `BacklightServices`) load no XCTest framework.

## Native-only daemon

`AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY=1` in the daemon's environment is experimental.
The daemon then never builds, adopts, prewarms, or starts the XCTest runner for a local iPhone or iPad Simulator.
The local guest uses the AXRuntime client in `apple/native-ax`. Its source fingerprint and compiler arguments separate its cache entry from the default guest. A missing native source fails preparation.
Provider Simulators, physical devices, and the other Apple platforms do not change.

- `open`, `close`, ordinary snapshots, and screenshots use `simctl`, this bridge, and the framebuffer reader.
- On iPhone, `home` and `app-switcher` use the existing guest Home key helper. Success confirms dispatch only. A single Home press from the switcher can restore the app.
- Input is limited to iPhone. The viewport alone cannot distinguish upright and upside-down iPad coordinates.
- Horizontal and vertical controlled scrolls require a foreground capture and measured keyboard state. Landscape gestures require a hidden keyboard. A selector press or long press requires a unique, named accessibility receiver at the point, checked again after the sender registers its delivery observer and before the host sends coordinates. Long presses require a unique accessibility identifier. The helper checks the receiver PID. It matches nonzero touch identifiers and counts anonymous downs and lifts separately on iOS 27. On iOS 26.2 alone, the legacy observer can verify only a lift in that app. It cannot verify delivery of the touch-down.
- Native-only iPhone launch observation allows up to three seconds after the first unverified owner read. A successful read ends the wait immediately. An expired wait does not prove ownership.
- A verified SharingUIService scene supports snapshots and single taps on a portrait iPhone. The bridge follows the host’s own AX reference, checks the executable, simulator and process generation, and maps the local view into the host frame. For Copy, More and Save to Files, both hits must identify the same English cell inside the scene. More must be unique and last in the app row. The Apps panel must be a full-screen second scene in the same service. Only Done in its navigation bar is hittable. The app must remain in front and SharingUIService must receive the contact. For dismissal, the app must own the dimming view and the point must be outside the scene. Other controls and the background stay non-hittable. Gesture captures still refuse with `remote-content-boundary`.
- Save to Files opens a separate extension. The reader requires the original share scene, a SaveToFiles executable on this simulator, a stable process generation, a filename field and one navigation control. Browse goes to the location list. Cancel returns to the share sheet. The Save button cannot receive a press. If a delivered tap has no verified destination, inspect the screen before taking another action. A slim simulator can display the picker without exposing its accessibility tree.
- A standalone Files picker uses DocumentManager.Service. On a full portrait iPhone simulator, the bridge verifies the app’s remote scene, the service generation, the navigation bar and the browsing tab bar. Only the English Recents, Shared, Browse and Cancel controls accept taps. A tab press checks the selected tab. Cancel checks that the picker left the app. A transition can leave the remote tree incomplete. A budgeted `wait` can observe again, but a snapshot still refuses the incomplete tree.
- `alert` reads titled UIKit alerts and app-owned action sheets. It does not treat arbitrary sheets or remote share extensions as alerts. SpringBoard prompts must start with `“App” ` or `Allow “App” to ` and identify exactly one installed app. Before sending a press, the sender compares the complete dialog and hit-tests the chosen button. The host then verifies disappearance.
- `clipboard write` sends UTF-8 data over stdin to a separate input helper. The helper loads Pasteboard directly. It requires the complete payload and a successful local-only save. Loading UIKit in the writer would also load XCTTargetBootstrap.
- `focus x y` requires one identified app field on a full-screen iPhone. The bridge checks the receiver twice. After one tap, it checks the foreground process and the focused field again. If confirmation fails, inspect the app before retrying.
- `keyboard press` supports named keys without modifiers in the same focused fields as Return. The helper dispatches one down/up pair. It does not confirm the effect of the key.
- In landscape, AXElement hit tests use panel coordinates. WebKit snapshots use app coordinates. For a scrolled page the bridge checks up to four visible labels. A match needs the same process, element reference and transformed frame within half a point on each edge. A frame mismatch on the same element stops the check. Alert button frames already use panel coordinates. The sender checks the observed rotation again before contact.
- `keyboard dismiss` checks the focused field and a live keyboard key, sends Consumer Eject once, and verifies that the keyboard hides. The field can keep focus.
- `keyboard status` reads keyboard visibility from the foreground snapshot. `keyboard enter` requires one focused plain or secure field with a unique accessibility identifier or a verified WebKit focus. The sender checks focus again before sending Return once. A successful command does not prove that the app submitted a form.
- With a positive `--delay-ms`, `type` and `fill` wait between confirmed graphemes. The next edit requires the same field, value and selection. Multiline WebKit editors can change intermediate values, so they require zero delay.
- Zero-delay `type` sends one Unicode event to a focused plain field. It checks the foreground process, field, value and selection before dispatch. It waits for the expected value and insertion point afterward. An `edit-unconfirmed` result may have changed the field. The helper never repeats the edit.
- For native app fields, `fill` requires a unique accessibility identifier on a `TextField`, `TextView` or `SecureTextField`. It checks the receiver before a focus tap. For an already focused UIKit text view, it checks the unique identifier, process and frame because the center can return no hit after Return. The sender checks the first responder and secure trait before replacement. An empty argument clears the selection. Secure fields accept printable ASCII one character at a time. The helper confirms the masked length and caret after each event. It cannot detect a same-length substitution. If confirmation fails, a partial edit can remain. Secure `type` stays unavailable because the first insertion can erase the old password.
- With `snapshot --actions`, the native client requests custom actions in the tree read. Only the names leave the simulator. The default route keeps the runner’s bounded per-element pass.
- On a full-screen iPhone, `back` requires one UIKit system back button in one navigation bar. Both hit tests must match. Two reads at least 150 ms apart must show the destination title and the old back button must be gone. An unconfirmed tap is never repeated. This route does not swipe from the edge.
- Admission refuses an operation that only the runner serves with `unsupported-device-backend`.
- `assertLocalRunnerPermitted` refuses a runner start that reaches the runner package with `native_only_simulator_runner_refused`.
- A bridge refusal is the snapshot's answer: `native_only_simulator_snapshot_refused`, with the bridge code in `details.snapshotRefusal`.
  It opens no circuit, so the next capture reads the bridge again.
- A capture joins a bridge build that is still running. The build's deadline or the request's cancellation ends the wait.

Use `open --surface springboard` and `snapshot -i` when SpringBoard owns the foreground.
The native route reads Home and the app switcher. In an explicit SpringBoard session,
a single selector press can reach a measured Home or Dock icon on a portrait iPhone.
The icon must have a matching label and identifier, Home ancestry and two matching live hits.
In the app switcher, use the full card identifier from `snapshot --raw`.
The engine checks the card under the main switcher window and verifies its scene ID twice.
A title label, a suggestion or a held press does not qualify.
The session stays on SpringBoard. If the tap opens an app, use `open <app>` before inspecting it.
Switching owners can make `--settle` unavailable after a successful tap.
The alert command still uses its separate dialog checks.

On iOS 27, a WKContentView can expose a page through its own AXRemoteElement.
The reader checks the referenced WebContent executable, simulator UDID and process start time.
It reacquires the app tree if WebContent returns AX error -25215 during startup.
Page nodes keep the WebContent PID. Only a button, link or labelled text field whose center is inside the page and the screen can report `hittable: true`.
A single selector press requires a unique control in the complete selector capture and two matching live hits in the same WebContent process.
WebKit can repeat a link on its only child. The reader accepts this pair only when both
elements have matching identities, frames and page PIDs and the child has no descendants.
The foreground app must receive the contact. A receipt cannot prove the URL, DOM event
target or navigation result. Check the resulting screen. Holds and ambiguous matches still refuse.

For WebKit `fill`, the resolved label, page PID, field type and frame must match a fresh hit in the complete tree.
The field must be the foreground app's first responder in the measured WebContent process.
For a populated multiline editor, the engine targets a text child because blank space can return no hit.
The hit must be the editor itself or static text inside it, with at most one intervening plain group.
Before each edit, the sender verifies the hit and the multiline trait.
After text reflows, the same first responder must confirm the new value and caret.
Identified UIKit text views and labelled multiline WebKit editors accept LF line breaks. A rich editor can retain a newline after Delete.
If the value is not empty, clearing reports `edit-unconfirmed`. A later fill can replace a non-selectable newline. It must confirm the new value and caret.
The helper checks the editing and secure traits, selection and value before each edit.
If the keyboard moves the field or the page redirects focus, the edit can stop after the focus tap.
Plain fields support `type`. For passwords, use printable ASCII with `fill`.
The helper verifies the mask length and caret position only. It never appends to a password.
Return and keyboard dismissal use the same focused element check.
For a shifted viewport, a live hit must match a visible label by reference, PID and frame.
An unverified page can still cause the entire snapshot to refuse.

These captures have no source in this mode:

- An app with unresolved visible remote content, such as a nested remote frame (`remote-content-boundary`).
- A registered system surface, or its host process that outlives its sheet (`system-surface-presented`).
- An app under a system alert or another foreground owner (`foreground-owner-unverified`).
- An app in an iPadOS window (`app-window-not-full-screen`).
- An app whose orientation differs from its window geometry (`window-coordinate-space-unresolved`).
- Observe-only captures.

An `open` of a custom-scheme URL cannot read or answer the simulator's `Open in` prompt.
If the app is not observable afterwards, `open` reports `launchConfirmationProbeFailure: runner`.

`isNativeOnlyIosSimulator` in `packages/platform-apple/src/simulator-native-only.ts` owns the mode.

## Startup

The helper initializes its framework runtime before it binds its listener, so a
connectable socket means the runtime is ready. Readiness does not create a
target root or change automation settings, and it does not prove that an app's
accessibility server can answer a capture. The host bounds startup and shares
one readiness allowance between binary preparation and helper startup.

## Target identity

The guest server reads the target's kernel start time before and after it reads the tree.
If the two reads differ, it refuses the read as `stale_target`.
If the request names `expectedProcessStartTime` and the target's start time differs, it refuses the read in the same way.
If no live process has the target pid, the reader answers the request, and the host explains a failed read with `ps`.
A tree carries the start time as `processStartTime`.
The host verifies the first read of a target generation with `ps`, and then sends that start time with each later read of the generation.
A tree that carries the expected start time needs no `ps` after it.

## Foreground ownership

The reader checks AXRuntime's primary foreground application before and after
acquisition. If the target is covered by system UI, ownership is unavailable,
or the owner changes during capture, it returns a typed failure without the
app tree. The existing route then uses XCTest, which owns system-modal
resolution. Secondary owners such as the return-to-app status-bar control do
not replace the native primary owner. An ownership refusal is evidence about
the screen, so the route sends only that capture to XCTest and keeps the app
generation on the bridge.

## System surface hosts

A registered system surface host, such as `SafariViewService` for a web sign-in
sheet, presents out of the app's process. While its sheet is up, the app stays
the primary owner, so the ownership check passes over the occluded app tree.
When a request names `surfaceHostExecutables` and `simulatorUdid`, the reader
reads the process table in place before acquisition, and again after an
acquisition that returned a tree. If a process of a named executable carries
this Simulator's `SIMULATOR_UDID` and its executable path ends with the named
executable, it returns the typed refusal
`system-surface-host-present` with `surfaceHostExecutable`, without the app
tree. If it cannot read the process table or place a matching process, it
returns `system-surface-host-unverified`. A host process that exited, gone or a zombie,
is absent: it presents nothing, and an unverified answer would keep every warm
capture off the bridge for as long as the process lingered. The host sends that capture to
XCTest and keeps the app generation on the bridge, because both refusals are
evidence about the screen. The route asks a ready runner's foreground read
first, and the request names the surface hosts only when that read cannot
answer. On a local Simulator, that read never starts or replaces a runner.

## Window placement

The snapshot API reports the frames of an app that runs in an iPadOS window
(Windowed Apps or Stage Manager) relative to that window, not to the screen.
Before acquisition, the reader compares the AXRuntime frame of the primary app
with the frame of the system app. Both frames use the native space of the
screen, also in landscape. If they differ, and no lit secondary panel explains the difference, the
reader returns `app-window-not-full-screen` without the app tree. Like an ownership refusal, this is evidence about the screen, so
the route sends only that capture to XCTest. If the runtime cannot report either
frame, the reader keeps the capture.

On an unfolded iPhone Duo, the app fills the inner panel, but the system app keeps the box of the dark
outer panel. Only when the frames differ, the reader measures the built-in panels in its own process:
`CADisplay` for size and `BLSBacklight` for power, the guest sources of ADR 0025. The app is full screen
only if all of these conditions are true:

- Exactly one panel is lit, and it is not the primary panel.
- The system app's frame fills the primary panel in one scale.
- The app's frame fills the lit panel in the same scale.

During a fold, both panels are lit, so the reader refuses.
For such a read, the reader keeps the identity of the accepted panel and whether it is turned, and proves both again
before each continuation and after acquisition. If the app then fills another panel, or the panel turned through a
quarter, the reader refuses the read.
The two frames stay upright when the interface turns, but the app's windows turn.
If the lit panel reports `rot90` or `rot270`, the app's first window must span the panel turned through a quarter.
The nodes below that window already use its space, so the reader publishes the window's box as the root's box.
`CADisplay` caches this orientation, so the reader updates that panel's display before each read of it.
The reader reads the orientation only of the secondary panel that the app fills, never on another frame mismatch.
An unknown orientation counts as upright. If the first window does not span the panel as it is turned, such as in a
Split View pane, the reader returns `window-coordinate-space-unresolved`.
The host cannot replace this check: it accepts a turned SwiftUI app and a Split View pane, because neither has a
window that is the quarter turn of the viewport that the host reads.

## Remote content

The reader snapshots one process. Two hosts put another process's UI into that
tree as an `AXRemoteElement` leaf: a WebKit page — Safari's or a `WKWebView`'s —
lives in a WebContent process under the web view, and a scene-hosted remote view
controller, such as a share extension presented over the app, lives in the
extension's process under a `_UISceneHostingView`. The guest returns the leaf as
delivered; the host refuses a tree in which such a leaf sits under either host
and reaches the viewport, or reports no frame (`remote-content-boundary`), and
routes that app generation to XCTest, which resolves remote elements (#2484). A
zero-area or off-screen leaf is published: it hosts nothing the capture can miss. Remote
elements under any other host are not classified, because no capture has shown one.
If the node cap or the depth cap removes the host, the capture still discloses it
as truncation.

## Coordinate space

The bridge cannot name the app's interface orientation.
The AX attribute `XC_kAXXCAttributeApplicationOrientation` (id 1503) resolves but reads 0 through the guest's snapshot channel.
Through XCTest's own reader, the same attribute fails with `kAXErrorServerNotFound`.
The only cheap service read is device orientation, which differs from the app's orientation on a rotation-locked app (#2659).
Thus, the host decoder counts window roots that report the app's box turned through a quarter.
If it finds one, it refuses the capture (`window-coordinate-space-unresolved`, kind `unsupported`), and the route uses the runner, which reads the orientation.
This refusal is evidence about the screen, so it has capture scope.
On an unfolded iPhone Duo, the reader already gave the root the box of the turned first window, so the decoder does not refuse a full-screen landscape app there ([Window placement](#window-placement)).

## Tree changes between reads

The reader reads a node again when the first read withheld its children.
If the second read returns fewer children than both the first read's count and the remaining node budget, the screen moved between the reads, as a scrolling list does when it recycles its cells.
The reader then refuses with `snapshot-tree-changed`.
If the node budget is the smaller bound, the reader keeps the children that fit and marks the capture truncated.
This refusal has capture scope, so the next capture of the same app uses the bridge again.

## Keyboard focus outside the tree

An accessible container, such as a React Native `Pressable` around a `TextInput`, keeps the input out of the tree.
While that input has focus, the tree has a keyboard but no focused node, and the app names the container as its responder.
The reader reads the responder only for a complete tree with a keyboard and no focused node, so other captures make no extra request.
If the app names a responder, the reader refuses with `keyboard-focus-outside-tree`, and the route uses the runner.
The refusal does not prove a hidden input, because another focused view can cause it too.
The runner adds an input only if the responder is a captured container and a hit test finds an input in it with proven focus, process, and parents.
Otherwise the runner returns its tree unchanged.
A request with `requireFullScreenWindow` comes from a read without an app session, which cannot use the runner, so the reader skips this check and returns the tree without the input.
This refusal has capture scope, so the next capture of the same app uses the bridge again.

## Elements listed twice

An app can list one element twice under one parent.
The reader publishes such an element once.
It compares the native element references, because distinct controls can have equal types, labels, identifiers, and frames.
If the references differ, or a node has no reference, the reader publishes both nodes.
The reader compares a node only with the last different node that it read under the same parent for the same reference.
The two nodes must be equal in every published fact, and their descendants must also be equal.
If they are not equal, the reader publishes both.
Thus, if one reference gives content A, then B, then A, the reader publishes all three nodes, because no read proves which content is current.
The runner applies the same rule to its private accessibility fallback.

## Trait typing

An iPadOS floating tab bar draws each item as a collection-view cell that holds an item view.
Neither node carries the button trait, but both carry the private tab-button trait (bit 28).
XCTest types such an element as `Button`, and the decoder does the same.
Otherwise, a `role=button` tab selector that matches the runner tree does not match the bridge tree.

A custom-drawn text input, such as a Compose Multiplatform text field, reports the automation type `Other` with the private text-entry trait (bit 18).
The decoder types such an element as `SecureTextField` with bit 24, else `SearchField` with bit 10, else `TextView` with bit 47, else `TextField`.
The decoder keeps a declared automation type.
Otherwise, the bridge tree reports the input as not editable, and a `fill` client refuses it.
Only the `TextView` case (bits 18, 33, and 47, from a Compose Multiplatform 1.12 `BasicTextField` on iOS 27) is captured live.
The other three cases and their order follow the trait names.

## Dimming views

Modal containment needs the `userInteractionEnabled` state of UIKit's dimming view.
The reader reads that attribute for dimming views only, with one follow-up read for each view.
A request for it on every node increases the capture time by about half on a large tree.
The presentation rule is in [`../snapshot-presentation/README.md`](../snapshot-presentation/README.md#modal-containment).

## Runner-served reader

A provider iOS Simulator, such as one on Limrun, cannot run the guest process.
There, the XCTest runner includes the reader sources of this directory and leaves out the socket server.
The `snapshotBridge` runner command reaches the reader through the runner's forwarded HTTP transport.
The runner answers that command on its own serial queue, off its journal and off the XCTest main thread.
The reader's accessibility calls run on a private serial queue.

The guest process ends itself when a read outlives its budget, because nothing can stop an accessibility call that never returns.
The runner must not end itself, because it also runs every XCTest command.
The runner abandons such a read (`bridge-read-abandoned`).
The runner admits one read at a time.
Until the admitted read returns, the runner refuses each new read (`bridge-read-in-flight`, capture scope).
After an abandoned read stays in flight for five seconds, the runner refuses with `bridge-reader-wedged`.
When the route knows the runner session id, that refusal retires the bridge for the runner session, across app generations.
Without a session id, the route treats it as a capture-scoped `bridge-read-busy` refusal.
The route clears its circuit and cached targets when the runner session changes.
The runner does not replace the reader queue, because a second concurrent accessibility read is not proven safe.
The daemon gives the runner its read budget minus a transport margin, so the runner abandons a slow read before the daemon loses the reply.

The daemon cannot list the provider Simulator's processes, so the runner names the app generation.
The `target` verb returns the pid and the process start time of the app's foreground process.
The `describe` verb refuses another process of the same app with `target-process-changed`.
The daemon keeps the target until a read refuses it with `target-process-changed`.
On a `targetFreshness: 'cached'` channel, the route asks for a fresh target before it trusts an open circuit.
If that request fails, the channel keeps its cached target, and the capture names no generation.

For the system-surface proof, the route starts the runner when none is live, and then reads only that runner session.
If the session id cannot be read, the foreground read answers `unknown`, and the bridge read names the surface hosts.
The runner then reads the process table of the Simulator that it runs in.
A sandbox that refuses that table gives `system-surface-host-unverified`, and the capture uses XCTest.

## Bounded depth recovery

A healthy capture uses one native request. If native acquisition rejects it,
`SnapshotBridgeCapture.m` retries supported native failure codes at lower depths
and fetches withheld children from their accessibility elements. The completed
tree keeps the original depth and node limits; partial trees disclose
truncation. The traversal depth counts edges below the root; native requests
count the root as one level. One native request reads at most 65 levels; deeper
levels, up to the 128-level bound, arrive through continuations. On deep trees
the AX server rejects a request that would return more than about 62 levels, so
there the first request is rejected once and the lower-depth retry applies. Each
acquisition allows two lower-depth retries, and recovery allows at most 64
native requests within the existing capture deadline, checks foreground
ownership on every request (the check before acquisition covers the first), and returns a failure when it cannot complete a
continuation. Budget exhaustion and malformed continuations use non-launch
failure codes, so the route falls back without launch re-polling. At each native
fragment boundary, an absent or invalid child count means unknown completeness
and fails closed. Natural leaves above that boundary need no continuation
evidence. Unchanged native dictionaries and child arrays are reused.

## Accepted-depth hints

The host source (`packages/platform-apple/src/snapshot-source/depth-hints.ts`)
remembers the native levels a finished recovery accepted, keyed by the resolved
target id, its app generation, and this producer. The next capture of that
generation sends `nativeLevelsHint`, so the guest's first request asks for the
accepted levels instead of re-paying the known rejection. A hint changes the
request strategy only: the delivered depth, node bounds, and completeness rules
are unchanged. Hints are learned only from a recovery that observed a rejection
and then finished (a tree bounded by the requested depth or node budget still
teaches), never cross apps, generations, or producers, and expire after eight
hinted captures so the next capture probes the full depth again; a capture that
merely succeeds at the hinted depth does not renew it. Explicit raw-depth
requests neither use nor teach hints. Every response carries `recovery`
(`requests`, `rejected`, `continuations`, `acceptedLevels`), which the host
emits as the `ios_snapshot_source_recovery` diagnostic.

## Recovery conformance

`contracts/fixtures/ios-ax-recovery-conformance.json` is the shared, executable
recovery contract for this bridge and the XCTest runner's private AX bridge.
`packages/platform-apple/src/snapshot-source/fixtures/recovery-conformance.m`
replays each case through `captureSnapshotTree`; the runner replays the same
cases through its own bridge in
`RunnerTests+AXRecoveryConformanceTests.swift`. Each expectation names the
outcome, the native request accounting, and the delivered tree as a canonical
preorder signature with its retained node count, so a producer that drops,
duplicates, reorders, or re-parents nodes cannot pass as complete. The fixture
records each producer's expectation and documents the intentional differences
(depth vocabulary, ladders, completeness evidence, budgets, hint lifetime).
