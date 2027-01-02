# ADR 0025: Foldable Apple Panels — Capture the Lit Panel

## Status

Accepted (2026-09-20).
The pose-settle amendment is dated 2026-09-21 under #2730.
The touch-overlay export diagnosis was corrected on 2026-09-22 under #2707.
The Android emulator pose amendment is dated 2026-10-10.
The no-panel refusal correction (#3761) is dated 2026-10-18.
The guest readback amendment is dated 2026-10-26.
The runner surface amendment is dated 2026-10-31.
The pose panel acceptance amendment is dated 2026-11-23. It adds an exception to the rejected pose-to-panel map.
This ADR covers iPhone Duo (iOS 27.1, `iPhone19,4`) and Apple devices with more than one integrated CoreDevice display.
The amendment below also covers foldable Android emulators.
The snapshot bridge amendment is dated 2026-12-26.
The single-panel capture amendment dated 2026-12-25 also covers local iPhone and iPad simulators.

An iPhone Duo has Apple's **outer display** and **inner display**.
It lights one panel at a time according to device pose.
This ADR separates two facts: **which panel a capture must name** and **what pose the device is in**.
An official host API answers the first question.
Only inference answers the second question.

## Rules at a glance

| Situation | Behavior |
| --- | --- |
| iOS simulator capture through `simctl` | First resolve the panel table: CoreDevice in the default device set, the guest helper in a scoped set. Capture the panel that the system currently lights. |
| Runner fallback after an eligible `simctl` failure | Follow the target app's window and capture the display that hosts it. Use the facts that the runner reports. Only a failure the fallback policy (`shouldFallbackToRunner`) accepts reaches the runner; other failures rethrow. |
| More than one integrated panel | Pass `--display=<panel name>` on every `simctl io screenshot`. Never use the implicit default. |
| Zero or multiple lit panels with a `primary` panel | Name the `primary` panel. Emit `apple_display_capture_ambiguous`. Report pose as `unknown`. |
| No sole lit panel and no `primary` panel | Refuse with `COMMAND_FAILED` and `details.reason: capture-panel-unidentified`. Never choose a panel by array order. |
| One integrated panel | Omit the display flag and pose. For eligible local simulators, read rotation and scale from the live display. For `simctl`, keep the scale probe and parallel rotation read. |
| Density normalization | Use the captured panel's `pointScale`. For runner fallback, use that capture's reported pixels-per-point. |
| Pose report | From panel power alone, report only `closed`, `fully-open`, or `unknown`, never a narrower pose. `fold` reports an exact pose only after hinge readings verify it. |
| Pose request | `agent-device fold <closed\|half-open\|open>` sends private HID inside the simulator. Then it reads the hinge angle back inside the simulator until the angle agrees. For `half-open`, two consecutive readings must agree. If the readings never agree, refuse the pose. |
| Lit panel after a named pose | Report only a measured lit panel that the pose lights: `primary` for `closed`, the other panel for `half-open` and `open`. Read the panel table again until a short deadline. Then omit `screen`. An unresolved table, or a table without measured panel power, ends the reads. A custom keyframe angle uses one read. |
| The first hinge read returns no sample | Refuse with `fold-pose-dispatched-unverified`. Panel power does not verify the pose. |
| The hinge reaches `half-open` but keeps moving | Refuse with `fold-pose-unsettled` and the observed and previous angles. An angle inside the open interval is an observed category, not a pose that the hinge holds. |
| External display | It is not a panel. It creates neither multi-screen classification nor a pose. |
| The panel table cannot be read | Return unresolved inventory. Preserve single-panel capture. An absent host feature is not a capture failure. |

## Contracts

`packages/platform-apple/src/core/display-inventory.ts` owns the panel model.
It is the only reader of panel tables on the host, and it selects the source.
The 2026-12-26 amendment lets the snapshot bridge measure panels for its own read.

- **Authority.**
  `xcrun devicectl device info displays --json-output` (`jsonVersion` 5) is the screen authority in the default device set.
  It reports these per-panel values:
  - `name`, also accepted by `simctl io --display`.
  - `displayId`.
  - `nativeSize`.
  - `pointScale`.
  - `currentOrientation`.
  - `type`.
  - `primary`.
  - `active`.
  - `backlightState`.
  It works for simulators with `reality: simulated` and physical devices.
  It resolves a simulator only in the default device set.
  For a simulator in a scoped set, the fold helper's `panels` mode is the screen authority.
  It emits the same entry shape from the guest sources that `dtdeviceinfod` relays to CoreDevice: `CADisplay` and `BLSBacklight`.
  The guest lists every integrated panel and omits only the facts it cannot read.
  Fold pose and rotation lit-panel reads explicitly request the guest table in either simulator set.
  Panel-count classification keeps the set-based source: CoreDevice in the default set, guest in a scoped set.
  Rotation confirms the lit panel because CoreDevice orientation can match the picker while the visible panel shows another orientation.
- **Completeness.**
  Both sources list one entry per integrated panel. A panel that the parser drops is not single-panel evidence.
  If two or more integrated entries exist and not all parse, the device is multi-panel without a capture panel. Capture refuses with `capture-panel-unidentified`.
  If the source cannot answer, the inventory is unresolved.
- **Panel power.**
  `backlightState` is authoritative. `active` is only a fallback because real payloads can omit it.
  A single-panel iPhone 17 reports `backlightState: activeOn` without an `active` key.
  An `active`-only parser would classify this panel as dark.
  The `BacklightState` union contains `activeOn`, `inactiveOn`, `activeDimmed`, `off`, and `unknown`.
  The first three mean lit.
  An unrecognized future value means `unknown`, not dark.
  An assumed dark state could select a panel without content.
- **Panel identity.**
  More than one `type: integrated` panel makes a device multi-screen.
  CoreDevice marks one panel `primary`.
  It is the outer display because it remains lit when the device closes.
  The complete model uses `primary` and the lit count.
  The inventory assigns no `outer`/`inner` labels because no caller consumes them.
  Every decision uses `primary` and panel power.
  Array order or geometry would create another authority that could silently invert identity.
  If the primary panel is also largest, `primary` still decides.
  In that case, emit `apple_display_primary_geometry_conflict`. Do not silently replace identity with a geometry rule.
- **Capture target.**
  `resolveAppleCaptureDisplay` resolves a panel or a refusal for every multi-panel device.
  It returns `undefined` only for a single-panel device or unresolved inventory.
  If exactly one panel is lit, name that panel.
  Otherwise, if CoreDevice marks a `primary` panel, name it, set `ambiguous`, and emit `apple_display_capture_ambiguous`.
  If neither identifies a panel, refuse with `COMMAND_FAILED` and `details.reason: capture-panel-unidentified` (#3761, merged 2026-10-18).
  Array order is not identity; the resolver never falls back to it.
  A multi-panel device never receives a capture without a display name.
  The implicit default caused the black-image, exit-0 failure.
  An explicitly named, possibly dark panel makes failure visible and diagnosable.
- **No pose field.**
  Panel power cannot distinguish Apple's `UIHinge.Status.fullyOpen` from `.partiallyOpen`.
  Both light the inner panel and darken the outer panel.
  A derived pose could therefore mean only "not closed", although it would appear factual.
  The inventory reports measured `primary`, panel power, geometry, and orientation.
  It leaves exact pose to the app under test through `UIHinge.status`.
  If a caller needs pose, it asks the operator and takes another snapshot.
- **No cached lit-panel inventory.**
  The probe executes per capture. The daemon caches only each device's multi-panel verdict, a hardware fact (see the 2026-11-16 amendment).
  An operator changes the lit panel through a fold or open action.
  Cached inventory could resume capture of the dark panel and recreate the failure.
  `IOS_APPLE_DISPLAY_PROBE_TIMEOUT_MS` limits the probe to 5s, below the subsequent 20s screenshot deadline.
  Thus, an unresponsive CoreDevice cannot consume the capture's own budget.
  Measured cost is 0.16–0.26s, compared with 4.93s for the screenshot.
  The guest probe costs about 0.3s. `IOS_GUEST_DISPLAY_PROBE_BUDGET_MS` limits it to 15s, including the first helper build.

## Why the default capture had to stop being implicit

Without `--display`, `simctl io screenshot` selects the **highest** screen ID, not the primary panel.
On a closed Duo, this is the dark inner panel.
It exits 0 with a valid black PNG. Every downstream consumer trusts that capture of nothing.

| Capture path | Before | After |
| --- | --- | --- |
| `screenshot` on a closed Duo | 669x951 @1x, mean luma 0.09 (black) | 466x678 @1x, mean luma 65.8 (the lit outer panel) |
| `screenshot` on an open Duo | 951x669 @1x, mean luma 241 (the highest screen ID happens to identify the lit inner panel) | 951x669 @1x naming `LCD-1` explicitly |
| `screenshot` on iPhone 17 | 402x874 @1x, mean luma 104.9 | unchanged |

This explains reports that the tool "picks the wrong screen" on iPhone Duo.
It was never a selection problem.
Only the lit panel is capturable.
Thus, the name of the lit panel is the whole fix, and a screen-selection flag is not warranted.

`SIMULATOR_MAINSCREEN_SCALE` also refers to one fixed panel.
A capture can use the other panel.
Density normalization therefore uses the captured panel's `pointScale`.

### Runner capture follows the app's window (#2728)

A named lit panel helps only captures that ask CoreDevice.
The runner previously captured the fixed `XCUIScreen.main` panel.
This affected fallback after `simctl` failure and every runner visual verification.
The selected panel depended on the build instead of the app.
The runner now resolves the app window first and reads the display from that same window instance.
It encodes the capture upright because a turned panel supplies a sideways buffer.

The capture reports its display ID, encoded pixel size, and image pixels-per-point.
Normalization uses this source metadata instead of a host-inferred scale.
If the runner reports nothing, it measured nothing.
In that case, normalization keeps its pre-panel result instead of borrowing a scale from a panel that nobody captured.
This payload is a cross-language contract, not a consumer-specific cast.
`packages/contracts/src/screen-capture-contract.ts` owns the read.
The Swift struct owns the write.
These are the only two declarations of its shape.
`contracts/fixtures/screen-capture-metadata.json` supplies the wire key and two measured poses.
The vitest twin and runner unit-test lane decode this golden table.
Contract drift therefore fails CI on both sides.

Capture first asks for the target app's window, then the system surface's window.
On a multi-panel device, it asks the system surface only when the app has no window at all.
SpringBoard owns the home-screen window.
Thus, a session without an app, or with a stopped app, can still resolve a window's display.
The result always names a display occupied by a window.
It never defaults to `XCUIScreen.main`, which is dark on a Duo when the app uses the inner panel.
A capture fails closed with one of four typed reasons (`RunnerAppScreenCapture.swift`).

- `unresolvedWindow` (`APP_SCREEN_WINDOW_UNRESOLVED`): neither window resolves.
- `unresolvedScreen` (`APP_SCREEN_UNRESOLVED`): a resolved window names no display. On a multi-panel device, it also covers a window list that cannot be read and a window the lit-panel walk cannot place.
- `unrenderableImage` (`APP_SCREEN_CAPTURE_UNRENDERABLE`): a resolved display yields an unrenderable image.
- `offLitPanel` (`APP_SCREEN_OFF_LIT_PANEL`): on a multi-panel device, every window of the target app is on the dark panel.

The query uses both `exists` and frame evidence to refuse an app without a window.
Such an app returns `(0,0 0x0)` from `frame` without an exception.
Geometry alone cannot prove that no window exists.

A visual check of the app's own transition requires different evidence.
The `back` fallback compares before/after captures to determine whether this app changed after receiving a leading tap.
Two SpringBoard home-screen captures are byte-identical regardless of the app's behavior.
System-surface fallback would therefore report false "unchanged" evidence for the failure under test.
The check observes the display of the app's resolved window.
Exception: if XCTest cannot resolve a window and the sole screen is provably the app's full-screen frame, the check uses that screen, the same route synthesized dispatch takes.
An iPhone app always occupies its sole screen; an iPad app does so only while the runner's full-screen proof (`RunnerFullScreenEvidenceFromForeground`) proves it.
A multi-screen device and a windowed iPad app still require a resolved window.
If neither route can name the display, typed refusal produces an unknown outcome instead of false no-change evidence from another process (#2728).

Required and optional helper consumers differ in their frame requirements.
`screenshot` and the `record start` bootstrap frame require a capture.
The recording writer takes its dimensions from that first image.
Each uses the shared `APP_SCREEN_*` reason for capture failure.
A runtime without a window therefore returns typed failure, never generic failure.
Keyboard stability and recording pumps tolerate nil frames.
An absent frame between polls is normal and supplies no display-identity evidence (#2728).

Measurements confirm both branches.
A session without an app and a bound session with a terminated app return `resolved=no` from the window query.
The subsequent capture names the lit panel.
On an unfolded Duo, it names `LCD-1`; the home-screen image contains no black pixel.
An app suspended through `home` retains a usable window.
It takes the first branch and captures its panel.

`screenshot` is a runner-lifecycle command and skips app-activation preflight.
On a fresh runner, this previously selected the runner host process, which has no window.
It now resolves the requested bundle ID for observation.
It never activates an app to determine its foreground display.
A live Duo runner route measured these results with unchanged command flags:

| Pose | Lit panel | Capture | Mean luma |
| --- | --- | --- | --- |
| Open (hinge 180°) | `LCD-1` (ID 3) | 951x669 @1x | 214 |
| Half-open (hinge 130°) | `LCD-1` (ID 3) | 951x669 @1x | 214 |
| Closed (hinge 0°) | `LCD` (ID 1) | 466x678 @1x | 177 |

The same command follows the app to the other panel in the closed pose without an explicit panel request.
Each row captures content; main-screen capture of the unlit panel returns black.

## Amendment: headless simulator HID replaces Device Hub (2026-09-22)

The guest HID experiment supersedes the Device Hub pose decision and its private-API rejection.
Git history retains that rejection, the obsolete UI discovery/sidebar process, and its evidence gaps.
`fold` runs a small Objective-C helper through `simctl spawn <udid>`.
It requires neither Device Hub nor host Accessibility.
After a cold boot, `open` shows the standalone Simulator app.
`open` has no Device Hub option.

The helper uses IOCFSerialize for `{provider: "com.apple.Virtualization.VirtualMachines", source:
"hinge-slider-control", type: "range", value: angle}`.
Inside the simulator, it dispatches a vendor HID event with usage page 0xff61, usage 0x5b, and version 0.
Requested angles are 0°, 130°, and 180°.
Half-open preserves the observed Book angle without a promise of UI animation or orientation parity.
Hinge readback and the half-open stability rule remain authoritative.

This decision explicitly accepts private HID for simulator folds.
The selected Xcode compiles packaged source into a unique temporary directory per request.
Cleanup occurs after success and failure.
Build and dispatch are bounded and cancellable, without UI fallback.
Local headless tests verified all three poses, panel changes, and an inner-panel screenshot.
Physical devices, logged-out hosts, and hosted CI remain unverified.
Duo coverage remains local.
An absent public setter did not prove that Device Hub was necessary.

### Timed hinge trajectories

`fold` accepts a preset or 2–64 `{atMs, angle}` keyframes.
Times start at zero and increase strictly to at most 60 seconds.
Angles remain in 0–180°.
One simulator process interpolates linearly against a monotonic clock at approximately 60Hz.
It skips missed frames instead of extending the timeline.
Equal angles express holds.
Preparation and final verification occur outside motion time.
Cancellation sends SIGTERM to simctl, followed by bounded SIGKILL escalation, so simctl can terminate the guest helper.
Abrupt simctl termination can orphan the animation.
Live cancellation at two seconds removed the guest process.
The hinge angle stayed at 67.9° beyond the five-second deadline.
Cancellation performs no automatic reset.
Final custom angles require readback within 0.5° and the existing interior stability check.
Category agreement alone is insufficient.
Shared golden fixtures define native and TypeScript validation.
Existing fold request policy expires refs on successful or interrupted mutation.
Hosted Duo tests remain local-only.

## Pose control: Device Hub's control, the hinge read's verdict

`agent-device fold` sets the pose.
The split above still holds: the press is not evidence, and the read-back is evidence.
The headless HID amendment above replaces the Device Hub press.
Git history retains the superseded Device Hub process.

In the 2026-09-21 run, `xcrun devicectl device motion hinge-angle --device <udid>` streamed the Duo simulator hinge angle over `Range:0-180°`.
Measured presets are Closed 0°, Book 130°, and Open 180°.
`--session-timeout` does not stop the stream.
Each read therefore uses devicectl's own `--timeout`, whose minimum accepted value is 5 seconds.
The sample printed before timeout is the reading.
This run did not establish support in every 27.1 toolchain.
On 2026-10-16, the host reports Xcode 27.1 build 27A9275 and devicectl 651.13.5.
Its `device` help lists no `motion` subcommand.
The 2026-10-14 fix (#3587) records the same limitation for that build, then identified as 27.1 RC.
Without a sample, the pose remains unconfirmed as described below.
The guest readback amendment below replaces this stream with a guest read.

`closed` and `open` are hinge end stops.
One read at the stop proves the pose.
Every other angle is `half-open`, including transient angles during movement.
An interior angle proves only a category.
A held pose requires two consecutive readings that both classify as `half-open` and differ by at most 0.5°.
Each read is one fresh sample, and consecutive reads are one second apart, so two reads of a moving hinge cannot land together.
Before the amendment, one run read 175.1° one stream after Book and 130° two streams later.
"Verified on a booted Duo" records the amended-rule run.

If the budget ends at another pose, refuse with `fold-pose-unverified` and the observed angle.
If it ends at unsettled `half-open`, refuse with `fold-pose-unsettled`.
A verified response includes the angle and lit panel's point size.
The guest switches panel power after the hinge stop, so the first panel read can name the panel lit before the fold.
Amendment (2026-11-23): for a named pose, the reported panel must be the measured panel that the pose lights.
That panel is `primary` for `closed` and the other panel for `half-open` and `open`, the only poses with panel measurements.
On `closed`, a lit `primary` panel is accepted even while the inner panel still reports a lit backlight: that backlight lingers after the hinge stop and after a fresh boot while the inner panel shows no app content.
Panel reads repeat until a short deadline, and each read's timeout ends at that deadline. Then the response omits `screen`.
An unresolved table, or a table in which no panel reports measured power, cannot show the switch, so it ends the reads.
A custom keyframe angle keeps one panel read, because no panel measurement exists for interior angles.
This is an explicit exception to the rejected pose-to-panel map below: the pose selects among measured panels and never supplies a panel.
That point size tells an agent its refs are stale.

A single-panel simulator is refused before mutation with `single-panel-device`.
The leaf fact refuses physical devices and every non-iPhone simulator OS.

## Amendment: an observed half-open angle is not a settled pose (issue #2730)

The former rule also reported `half-open` when the four-read budget ended while the hinge still read `half-open`.
The reason was that a refusal was not allowed to name the requested pose.
This confuses an observed category with a completed pose change.
A hinge crosses the half-open interval on every movement between end stops.
Four readings inside the interval without agreement describe motion, not a held Book preset.
The interval also cannot specify one angle.
The Device Hub Book preset measured 130° on this iOS 27.1 Duo.
That measurement is device-specific; stability is the success condition.

`fold half-open` succeeds only when two consecutive readings classify as `half-open` and differ by at most 0.5°.
Numerical proximity across a category boundary is insufficient.
179° is `open`, while 178.8° is `half-open`.
Their 0.2° difference does not prove one held pose.
If the budget ends at unsettled `half-open`, fail with `COMMAND_FAILED` and these details:

- `details.reason: "fold-pose-unsettled"`
- `requestedPose`
- `observedPose`
- `hingeAngleDegrees`
- The previous reading.

The message says the hinge was observed half-open but did not settle.
It never claims failure to reach half-open, which the observation disproves.
`fold-pose-unverified` remains the reason when the budget ends at another pose.
It classifies only the final sample.
A hinge that passes through `half-open` and ends at an end stop is refused as unverified, because its final pose is not the requested pose.
Cancellation and open/closed end-stop rules remain unchanged.
An unsettled fold consumes the whole read budget.

If the first hinge read returns no sample, the pose remains unconfirmed regardless of cause.
Examples are a runtime without `CMAngleManager` and a helper that delivers no valid sample in 3 seconds.
HID has already dispatched, so refusal uses `fold-pose-dispatched-unverified`.
This distinguishes unconfirmed dispatch from an observed contradictory pose.
`hingeReadFailure` retains the read failure.
Its stderr supplies the cause instead of an assumption.
If panel power identifies exactly one lit panel, the error includes `screen` evidence.
Panel power cannot distinguish `half-open` from `open`, so the `screen` evidence is never promoted to a verified pose.
A later no-sample read after an earlier sample retains its own reason.

## Amendment: guest readback for hinge and scoped panels (2026-10-26)

`devicectl` resolves a simulator only in Xcode's default device set.
Its simulator plugin looks up `defaultDeviceSetWithError:`, and no flag or environment variable selects another set.
A simulator in a scoped set (`--ios-simulator-device-set`, as Simlock leases use) therefore had no hinge readback and no panel table.
`fold` refused it with `unsupported-device-scope`.
devicectl 651.13.5 also has no `device motion`.
On that toolchain, `fold` attempted the hinge read and reported `fold-pose-dispatched-unverified` in the default set too.

Both CoreDevice facts come from the guest daemon `dtdeviceinfod`.
It reads the hinge through private CoreMotion `CMAngleManager`, and the panels through `CADisplay` and BacklightServices `BLSBacklight`.
The fold helper now has four modes, and each run is a separate `simctl spawn` that honors the set:

- `set <pose|keyframes>` dispatches HID and observes nothing.
- `hinge` takes one fresh `CMAngleManager` sample and sends no HID. It prints `{"version":1,"angleDegrees":…,"angleValid":…}`.
- `panels` prints the integrated panels in the `devicectl device info displays` entry shape.
- `rotate <orientation>` dispatches HID and observes nothing. The next amendment describes it.

Simulator pose verification uses `hinge` for every simulator. HID completion is dispatch evidence only.
The observation is independent of the dispatch: a separate process reads the resulting hinge state and never echoes the request.
The host applies the existing pose, target-angle, and stability rules.
Capture uses `panels` only for a simulator in a scoped set. The default set keeps CoreDevice, which is faster (0.11s against 0.33s) and covers physical devices.
On 2026-10-26, a scoped and a default-set iPhone Duo on iOS 27.1 read 0°, 130°, and 180°, the Device Hub preset values.
Guest panel power matched CoreDevice for each pose, and screenshots captured the lit panel.

This amendment accepts private CoreMotion and BacklightServices symbols, in addition to the private HID already accepted.
The helper checks each selector before it calls it.
A runtime without `CMAngleManager` yields no sample, so `fold` reports `fold-pose-dispatched-unverified`.
A runtime without `CADisplay` yields an unresolved panel table.
A runtime without `BLSBacklight` reports each panel's power as `unknown`, so the capture rules name the `primary` panel and set `ambiguous`.

Rejected alternatives:

- **Keep devicectl for the default set: rejected.** It keeps a known failure on 651.13.5 and two hinge readers.
- **`simctl io enumerate` as the scoped panel table: rejected.** It reports every port as `Power state: On`, so it cannot identify the lit panel.
- **The lit panel derived from the hinge pose: rejected.** Panel identity and power must be measured. A pose-to-panel map is a second authority.
  Exception (2026-11-23): after a named pose, `fold` uses the pose to reject a measured panel that the pose does not light. The pose never supplies a panel.
- **Refuse capture on a scoped multi-panel device: rejected.** The guest reports measured panel power, so the existing capture rules apply unchanged.

## Amendment: foldable rotation through guest HID (2026-10-26)

`XCUIDevice.orientation` has no effect on an iPhone Duo simulator, and the runner readback repeats the requested value.
`devicectl device orientation set` reports success and has no effect on a simulator that `simctl boot` started.
`orientation` therefore rotates a multi-panel simulator through the guest device-state control: the HID event that Device Hub's orientation menu sends (`orientation-picker-control`, type `enum`).
The picker accepts `pud` for upside-down dispatch, which the inner panel needs to show landscape-left.
The user target `portrait-upside-down` remains refused with `unsupported-foldable-orientation`.
Routing uses the `fold` admission and the set-based panel-count source. A resolved panel count is a hardware fact, so the daemon probes each simulator once.
A supplied helper is a reuse handle; only an explicit guest-source request changes the default-set source.
Thus, classifying a single-panel default-set simulator does not prepare the fold helper.

The picker offsets were measured on iPhone Duo; a new multi-panel model needs its own mapping.
In both simulator sets, the helper reads the guest panel table and dispatches the fixed picker value for the established lit panel.
The table maps the outer panel at zero offset and the inner panel at +90 degrees.
Only a fresh `currentOrientation` from an established lit panel confirms the requested visible orientation.
An incomplete table, unknown-power sibling, or multiple lit panels cannot confirm or dispatch.
A repeated visible target dispatches nothing; delayed reads wait without resending to the same panel.
A target that never appears is refused with `orientation-unverified` in either set.
An unresolved guest read inside the settle loop neither confirms nor dispatches; the loop retries it.
An unresolved final read reports `orientation-panel-table-unavailable` and points to the inventory diagnostic.

Rejected alternatives:

- **CoreDevice orientation readback: rejected.** Its picker sample can lag and can match the request while the visible inner panel is a quarter-turn away.
- **Other guest device-orientation APIs: rejected.** CoreMotion `CMDeviceOrientationManager` reports `Ambiguous`, and `BKSHIDServicesIsOrientationLockedWithOrientation` reports 0 after a rotation.
- **Dispatch without a lit-panel verdict: rejected.** An acknowledgement alone can report false success.

## Pose is derived from panel power, and official control does not exist

Apple's **app-side, read-only** API exposes `UIHinge.status` as `.closed`/`.partiallyOpen`/`.fullyOpen` through `UIHingeInteraction`.
SwiftUI exposes `DeviceHinge` / `.onHingeChange`.
Both require `ios(27.1)`.
There is no `UITraitCollection` hinge trait.

No **official** host control channel exists.
The shipping-toolchain investigation recorded these candidate results:

| Candidate | Result |
| --- | --- |
| `simctl` subcommands | No `hinge`/`fold`/`pose` surface; No such token in the `simctl` binary or in `CoreSimulator.framework` |
| `simctl io` | `screenshot`/`recordVideo` take `--display`; `screenConfig` sets `power` and `geometry` per screen — Neither changes hinge state. |
| XCUITest | No hinge token in any `XCUIAutomation` header; `XCUIDeviceButton` is Home/VolumeUp/VolumeDown/Action/Camera only |
| CoreDevice | The initial 2026-09-20 examination found `com.apple.coredevice.action.streamhingeangle`, `HingeAngleManager`, `DeviceHingeAngleSnapshot`, and `HingeAngleStreamConfig` in `/Library/Developer/PrivateFrameworks/CoreDeviceUtilities.framework` and `dtdeviceinfod`. The Duo then reported no such feature. The 2026-09-21 run above later observed a CLI stream. |
| `devicectl` | `device info displays` reports panel state only. Hinge-stream availability depends on the toolchain; the 2026-10-16 host examination above found no `device motion`. |
| `Xcode.app` frameworks | No hinge reference in `Xcode.app/Contents/{SharedFrameworks,Frameworks}`, Device Hub control is therefore not a hinge API shipped inside Xcode. |

Two searches came back empty, not negative. This ADR records them as limits, not as refuted claims:

- The investigation did not enumerate the simulator guest runtime for a host-reachable control channel.
  Symbol searches found private SpringBoard `SBDisplayToolService`, `com.apple.springboard.sbdisplay.service`, and these methods:
  - `setPrimary:displayUUID:`
  - `setBacklightState:displayUUID:`
  - `replayHingeSamplesWithOptions:path:`
  They also found `SBContinuousFoldController` and a `com.apple.springboard.fold` notification.
  No client, launch path, or invocation from this host was found.
  This is an **unproven private lead**, not an adopted mechanism or proof of possible pose control.
- Device Hub's control could reside in a private framework outside `Xcode.app`.
  That would still not provide a usable API.

Panel-power-derived pose still covers Apple's `fullyOpen` **and** `partiallyOpen`.
Only hinge-angle readback or in-app `UIHinge.status` distinguishes them.

## Refuted alternatives

- **Pose commands backed by `simctl io screenConfig power`: rejected.**
  It does not change `UIHinge.status`.
  The app would not behave as folded, and tests could pass for a state absent from the device.
- **Pose commands backed by coordinate clicks on Device Hub: rejected.**
  Coordinates cannot identify the target window/device and require Screen Recording for alignment.
  The superseded accessibility approach named the control, window, and device row and required only Accessibility permission.
  That approach still required hinge readback instead of trusting the press.
- **A `fold` that reports the requested pose: rejected.**
  A press on the wrong Device Hub window can silently succeed.
  Only hinge-angle readback proves movement of the selected device.
- **Luma or content heuristics for panel selection: rejected.**
  Black screenshots can represent valid content.
  Repository policy prohibits pixel-based decisions when typed facts exist.
  CoreDevice directly reports `active`/`backlightState`.
- **A `--screen outer|inner` flag: rejected as unnecessary.**
  The inactive panel renders black, so its capture contains no content.
  Revisit only when a device shows content on two panels simultaneously.
- **The device type's `capabilities.plist` as panel inventory: rejected.**
  It lacks the live panel state that `devicectl` reports.
  `devicectl` also works identically on physical devices.

## Consequences for agents

Pose changes move the app to a panel with a different point size.
Refs and coordinates do not survive the change.
`agent-device help foldable` and `fold`'s message state this requirement.
Agents fold to each requested pose and take another snapshot instead of assuming pose.

`simctl io recordVideo` shares screenshot's implicit display default.
Recording therefore names the lit panel through the same resolver.
On an open Duo, the 27.1 toolchain accepts and honors the panel name.
The measurements sample mean luma across the complete frame:

| `recordVideo` argv | exported size | mean luma |
| --- | --- | --- |
| `--display=LCD-1` (lit inner) | 2006x2852 | 241.42 |
| `--display=LCD` (dark outer) | 1398x2034 | 0.00 |
| no `--display` | 2006x2852 | 241.42 |

`record start`/`record stop` exit 0 in both poses.
With `--hide-touches`, export preserves captured geometry: `2006x2852`, mean luma 241.42.
Before #2707's fix, touch-overlay export without that flag lost track geometry and, on long clips, frames.

### The touch-overlay export lost geometry for any capture, not a rotated one (#2707)

Touch-event overlays caused the failure, not panel rotation.
#2707 measured an iPhone 17 simulator with iOS 27.0, a non-rot90 panel, and Xcode 27.1 beta:

- Four seconds without interaction exported intact `1206x2622`.
- Ten seconds with two taps exported `220x480`.
- The same taps with `--hide-touches` exported `1206x2622` with changing screen content.
- A 97-second touched recording exported `480x220` with mean luma 0.00 throughout.

The earlier attribution to the inner panel's `rot90` track was incorrect.
All then-known failing samples used that panel.
The apparently intact non-rotated sample had no touches.
`recording-overlay.swift` copies untouched raw `simctl` capture through without changes.
Thus, `--hide-touches` and an empty gesture list preserved capture.
The failure belonged to overlay export, not the panel.

Synthetic capture measurements on this host identified the export preset as the cause.
Overlay burn-in fully re-encodes through `AVAssetExportSession`.
The default `medium` tier selected `AVAssetExportPresetMediumQuality`.
This fixed-canvas preset reduces the long edge to 480px.
It changes `1206x2622` to `220x480` and landscape capture to `480x220`.
Only `AVAssetExportPresetHighestQuality` preserves arbitrary geometry.
Hardware encoding makes full-resolution export inexpensive: approximately 1–2s for 90s at `1206x2622`.
Thus, `high` was not slower.

`recording-overlay.swift` exports every composited overlay through the geometry-preserving preset at both quality tiers.
An empty gesture list skips the overlay export and copies the raw capture unchanged.
`--quality` no longer reduces capture resolution.
Before adoption, it verifies that the composited track's resolved size matches the capture.
It also rejects uniformly black output when the raw capture had visible content.
Either failure throws instead of publishing the output.
The caller drops the overlay, retains raw capture, and reports `overlayWarning` on `record stop`.
The same synthetic captures now match `--hide-touches`:

| Overlay | Interactions | Exported size (before → after) | Black? |
| --- | --- | --- | --- |
| default | two taps, 1206x2622 source | `220x480` → `1206x2622` | no |
| default | taps + scroll, landscape source | `480x220` → source size | no |
| `--hide-touches` | two taps | `1206x2622` → `1206x2622` | no |

The `after` column comes from this host's offline synthetic harness.
It reproduces the failure and confirms preserved geometry after the fix.
`test/integration/recording-overlay.test.ts` covers the default iOS simulator and Android emulator cases, not a non-rot90 target or a Duo inner panel.
`AGENT_DEVICE_RECORDING_E2E` gates all of these cases, and no CI lane sets it.
On-device completion measurements for a non-rot90 target and a Duo inner panel are an open gap.
The test compares touched export with a `--hide-touches` control.
It asserts equal track size and verifies that the overlay drew touches.

The device test reads transform-applied export dimensions through AVFoundation.
`test/integration/support/recording-inspect.swift` reports `renderWidth`/`renderHeight` through the overlay tool's same `resolvedRenderSize`.
Thus, `rot90` comparison uses upright geometry instead of the sideways encoded grid.
Shipped packages gain no second MP4 geometry parser.

A quarter-turn transform can place the upright frame outside a zero-origin composition canvas.
Duo inner capture has natural size `2006x2852` and transform `[0, 1, -1, 0, 0, 0]`.
Its upright `2852x2006` bounds start at `x=-2852`.
Without translation into the render canvas, the transform clips content and triggers the all-black check (#2774).
The overlay derives render size and origin translation from the same transformed bounds.
Native export regressions cover identity, translated quarter turns, and negative-origin quarter turns.
They assert upright content, unchanged geometry, and drawn touches.

## Verified on a booted Duo

In the closed pose, `screenshot` changed from `669x951` at luma 0.09 to `466x678` at luma 65.8.
A Safari address-field tap at `(191, 620)` opened the keyboard.
The `examples/test-app` dev build produced a 41-node `snapshot -i`.
A tap at `(345, 301)` dismissed the dev-menu sheet.
A Catalog-tab tap at `(128, 626)` settled `+19 -15`.

After an operator opened the device, capture explicitly named `LCD-1` at `951x669 @1x`.
`snapshot -i` returned Safari nodes on that surface.
`tap @e4` resolved inside it at `(590, 478)`.
`find text` found text sent through `type`.
Hit tests and readback therefore followed the lit panel.
A pre-fold ref was refused as an expired frame instead of replayed at the new point size.

The amended settle rule was verified on a booted iPhone Duo with iOS 27.1 at that PR's head.
`fold open` reported an end-stop reading of 180°.
From that pose, `fold half-open` reported 130° and `LCD-1` at `669x951pt`.
The moving hinge settled inside the interval.
The two-reading requirement therefore preserved the Book preset.
A subsequent `devicectl device motion hinge-angle` stream printed `Angle:130,0° Velocity:+0,0°/s`.
This confirmed the settled pair's result.
The session closed and its daemon stopped after the run.

## Which XCTest capture surface sees the lit panel

#2727 compared every runner-reachable `XCUIScreenshotProviding` surface against `simctl io screenshot --display=<panel>` for CoreDevice's lit panel.
The targets were iPhone Duo with iOS 27.1 and Xcode 27.1 beta, closed at 0° and open at 180°.
A 130° session with different app content corroborated results.
An iPhone 17 with iOS 27.0 served as the single-panel control.
Hinge readback determined pose, not the requested preset. The amendment above makes hinge readback the only defensible source for these recorded poses.
Two initial inner-panel sessions requested open but read back 130°.
They therefore serve as corroboration; the settled 180° session supplies the table.

Each session showed a different app screen to distinguish panel content.
The app remained unchanged between the reference and runner captures.
Thus, luma differences reflect sources rather than content changes.
Mean luma uses a 48x48 resample.
CoreDevice `displayId` supplies identity, and decoded-pixel comparison supplies agreement.
No claim here depends on luma.
PNG headers supply captured dimensions in native panel geometry.
Capture orientation presents some images turned.

| Capture surface | Outer panel lit (closed) | Inner panel lit (open, 180°) | Verdict |
| --- | --- | --- | --- |
| `simctl` capture of the lit panel | `1398x2034`, luma 221.86 | `2853x2007`, luma 192.02 | reference |
| `XCUIScreen.main.screenshot()` | `1398x2034`, luma 221.90 | `1398x2034`, **luma 0.00** | Names the outer panel in every pose. Correct only when that panel is lit. |
| `XCUIApplication.screenshot()` | `1398x2034`, luma 221.90 | `2006x2852`, **luma 0.00** | Inner geometry, outer content. Follows `app.screen`, fixed to panel `1`. |
| `XCUIScreen.screens[i].screenshot()` | its own panel | its own panel | Correct per object. The caller must name the panel; there is no default. |
| Resolved `window.screenshot()` | `1398x2034`, luma 221.90, 0 of 2,843,532 pixels differing from that panel's own screen capture | `2006x2852`, luma 192.03, 142 of 5,721,112 pixels differing by at most one per channel | **Captures the display the window is on in every pose** |
| `window.screenshot()` with no prior `frame` read | not run | identical to the row above, 0 pixels differing | The element resolves its own snapshot. The frame-first rule applies only to the identity read below. |
| `element.screenshot()` | `566x168` crop of a `188.67x56` pt cell | `168x1061` crop of a `353.67x56` pt cell | Correct. The crop uses native panel geometry and is turned relative to the element frame. |

The 130° session reproduced every inner-panel verdict.
`XCUIScreen.main` and application captures were black.
Window capture matched the panel screen capture within 187 pixels of 5,721,112 at content luma 236.91.
Window capture therefore produces the pixels of its window's display.
It is the only measured full-panel surface that required no pose knowledge.
`element.screenshot()` also followed the fold but returned only one element.

The image cannot establish these four facts:

- **Identity and declaration limits.**
  `XCUIScreen.h` declares only `screens` and `mainScreen`.
  It describes `mainScreen` as "the primary screen of the device".
  Selection of the outer panel in every pose is therefore documented behavior.
  On all measured screens, KVC answered `displayID`, `scale`, and `bounds`.
  `frame` and `name` raised `NSUnknownKeyException`.
  No XCTest header in this toolchain declares these keys.
  This identity read has the same undocumented dependency as #2724's gesture routing.
  #2728 inherits that breakage risk with either choice.
  It should reuse #2724's resolved-display read instead of adding a third path to the private key.
  The ordering from #2724 reproduced here.
  `app.screen` and an unresolved window reported `displayID` `1` while the app visibly occupied panel `3`.
  The resolved window reported `3`.
  `XCUIScreen` supplies neither panel power nor a `displayWithID:` lookup.
  Selection filters `XCUIScreen.screens`; CoreDevice retains `backlightState` authority.
- **Geometry.**
  Capture reports its panel's scale, measured as `3`, equal to CoreDevice `pointScale`.
  Geometry is native, not interface-oriented.
  On the `rot90` inner panel, the PNG is `2006x2852` with landscape content rotated inside it.
  The `UIImage` capture orientation has raw value `3`, whose display size transposes the panel.
  `simctl` exports the same panel upright as `2853x2007`.
  Production runner encoding and `XCUIScreenshot` encoding produce 0 different pixels from one capture, despite `358,402` versus `328,181` encoded bytes.
  The rotation therefore belongs to capture, not encoding.
  Rotation alone cannot equalize the images: raw `2006x2852` and `simctl` `2853x2007` differ by one pixel per axis.
  The shipped encoder draws upright at the image's own logical size and scale, without a crop.
  It preserves the one-pixel difference.
  Stretching to nominal CoreDevice dimensions would invent pixels absent from capture (#2741).
- **Overlays.**
  Screen capture and window capture both capture a display; window capture crops it to the window.
  Both include the software keyboard, SpringBoard permission alerts, and status bar.
  However, that alert's own window resolved to `displayID` `3`, the dark panel in the closed pose.
  Its capture returned a black `668x950` crop, indistinguishable from other dark-panel captures.
  The investigation did not measure a system window on the lit panel.
  System-surface verification therefore uses the app's panel instead of the system window.
- **Unresolved window.**
  A nonexistent element raises `Element Window (First Match) cannot request screenshot data because it does not exist` for screenshot requests.
  This refusal belongs only to the element route.
  `XCUIAutomation` also contains `Could not resolve displayID for snapshot %@; falling back to main display (id %lld)`.
  An internal snapshot-to-display failure can therefore silently select the main display.
  The helper resolves the window itself and reports its own typed reason.
  It does not use that message text as a contract.
  A default to `XCUIScreen.main` would recreate the original failure.

Every surface agreed on the single-panel control: one screen, `1206x2622`, `rot0`, upright crops, and no rotation correction.
A window-resolved source changes only explicit identity there.

## Interaction display and viewport

On an unfolded Duo, `XCUIApplication.frame` reports inner-panel native portrait coordinates, 669x951.
The app window and controls report landscape coordinates, 951x669.
The iOS capture viewport and synthesized gesture reference frame therefore use the resolved app window.
Normalization against the application frame rotates an already-oriented window.
Inversion of that normalization alone does not produce native digitizer coordinates.
The measured inner-panel button row in `contracts/fixtures/window-coordinate-space.json` maps window (476,226) to native digitizer (226,475).

Synthesized gesture records use `initWithName:displayID:interfaceOrientation:` and the resolved window's `screen.displayID`.
The window frame read must precede its screen read.
An unresolved element can still report the main screen.
`app.screen` is not authoritative for interaction display on this device.
Coordinate-based XCTest actions also originate at the resolved window.
Long presses and coordinate fallbacks therefore retain its display identity.

The panel table remains authoritative for host screenshot and recording panels.
Gesture routes follow the target app's window without a fixed panel ID or cached pose.
Verification must observe a fresh app-visible outcome.
Event synthesis success and `TouchEventsCompleted` alone do not prove a hit.
On iOS 27.1, explicit inner-panel events reach UIKit.
The silent misses investigated here came from default outer-display routes and incorrect viewports, not a prohibition on inner-panel delivery.

## Accepted evidence gaps

- **Runner capture on a physical foldable.**
  The app-display route was verified on simulated Duo open, half-open, and closed poses.
  The same route remains untested on physical foldables.
- **Runner frame observations.**
  Keyboard settling, screen recording, and navigation fallback now sample the display that owns a window.
  Each records its observation in `runner.log`.
  Keyboard settling was observed once on a lit panel behind a `returnKeyType="done"` field:
  `AGENT_DEVICE_RUNNER_KEYBOARD_STABILITY samples=3 captured=3 settled=yes`.
  Navigation fallback was observed once on a lit panel as the no-change control (#2741):
  `AGENT_DEVICE_RUNNER_IN_APP_BACK_VISUAL_VERIFICATION ... changed=no`.
  Neither was observed during a pose change.
  Screen recording was never observed.
  A mid-recording pose change moves capture to another display under a writer sized from the first frame.
  This mismatch remains untested.
- **Desktop capture paths.**
  Two `#if os(macOS)` screenshot siblings in `RunnerTests+CommandExecution.swift` still capture the desktop screen.
  `AgentDeviceMacOSHelper` also reaches it through Screen Capture Kit.
  Only iOS branches changed target.
  Desktop behavior remains unmeasured here.
- **A slowly settled hinge.**
  Four reads consume twenty seconds of streams.
  A Duo that takes longer to settle inside `half-open` is refused.
  The former rule would have reported pose.
  Every Duo run observed for this change settled within budget.
  No slower simulator was observed, so the budget remains unchanged rather than increasing for an unobserved case.
- **Physical foldables.**
  The leaf fact refuses a physical device.
  The hinge stream was never exercised on a physical device.

## Android emulators (amendment, 2026-10-10)

The same `fold` command poses a foldable Android emulator.
It keeps the two facts of this ADR separate in the same way: which panel a capture must name and what pose the device is in.
There is no host display authority.
Emulator-console `posture <id>` sets the hinge sensor to the profile's angle:

- Pixel folds: 0°, 90°, 180°.
- Generic "7.6in Foldable": 15°, 90°, 165°.

Verification polls `cmd device_state print-state` until the guest commits the posture's `CLOSED`, `HALF_OPENED`, or `OPENED` state.
`WindowManager` derives `FoldingFeature` from this state.
Hinge-sensor readback supplies the reported angle; it does not determine success.
All observed Android profiles use 90° for half-open; Duo uses 130°.

A fold to the cover display can show keyguard.
Emulator images do not honor Android's "continue using apps on fold" setting.
`fold` dismisses keyguard so later captures show the app instead of the lock screen.
A profile that lists none of these device states has no hinge.
It is refused as `single-panel-device`, the same typed reason as a single-panel simulator.
Keyframes and panel geometry remain Apple-only.
The emulator console supports only fixed postures.
Android reports the app window on the next snapshot instead of a panel.

## Amendment: the lit panel chooses the runner's window (2026-10-31)

SpringBoard keeps windows on both panels. Its first window is the outer panel's status bar, whichever panel is lit. The runner booked gestures, the synthesized reference frame, the snapshot viewport, and the capture display against that window. A home-screen gesture could therefore land on a dark panel.

Decision: requests that search app windows or observe a screen name the lit panel before dispatch.
The [TypeScript policy](../../packages/apple-runner/src/runner-command-traits.ts), [Swift policy](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerSurfacePolicy.swift), and [shared fixture](../../contracts/fixtures/runner-surface-policy.json) own command classification.
Modal commands resolve their prompt through the modal owner instead of booking an app window in advance.

Omitting `litPanel` preserves the historic route.
This includes single-panel devices, unsupported devices, unknown or backed-off inventory, and multi-panel devices whose power is ambiguous or whose inventory is incomplete.
A known multi-panel device whose table does not answer refuses before dispatch with `COMMAND_FAILED`, `reason: panel-table-unreadable` and `runnerErrorCode: APP_SCREEN_UNRESOLVED`; a read that spends the request budget refuses with `reason: panel-probe-budget-exhausted` ([owner](../../packages/platform-apple/src/foldable/runner-panel.ts), [tests](../../packages/platform-apple/src/foldable/runner-panel.test.ts)).

A request that names a lit panel books its window before dispatch and refuses before any gesture or read: `APP_SCREEN_OFF_LIT_PANEL` when every app window is on another display, `APP_SCREEN_WINDOW_UNRESOLVED` when the app has no window, and `APP_SCREEN_UNRESOLVED` when the window list cannot be read or placed ([resolver](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerXCTestEventBridge.m), [resolver tests](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/UnitTests/RunnerTests+XCTestEventBridgeTests.swift), [booking tests](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/UnitTests/RunnerRequestPanelTests.swift)).
A walk that finds no window and records an XCTest issue has not shown that the app has none: a rejected tree, a window gone during the walk, and a hung query all answer that way. It refuses with `APP_SCREEN_UNRESOLVED` and a message that names the unread windows ([owner](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerRequestPanel.swift), [booking tests](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/UnitTests/RunnerRequestPanelTests.swift)).
The booking walk is bounded, while element search reads every window on the lit display and refuses with `APP_SCREEN_UNRESOLVED` instead of answering no match when it proves none ([owner](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerRequestPanel.swift), [booking tests](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/UnitTests/RunnerRequestPanelTests.swift)).
Booking is request-scoped, so delayed work stays on its own command's panel ([owner](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerRequestPanel.swift)).

A lit-panel snapshot keeps only windows whose snapshot reports the lit display, drops a window that reports none, and refuses with `APP_SCREEN_UNRESOLVED` when no window is proven ([owner](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+Snapshot.swift), [booking tests](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/UnitTests/RunnerRequestPanelTests.swift)).
A pin to any backend other than the tree backend refuses with `UNSUPPORTED_OPERATION`, because only that backend proves display identity ([owner](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+SnapshotExecution.swift), [booking tests](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/UnitTests/RunnerRequestPanelTests.swift)).
A capture asks the system surface only after `APP_SCREEN_WINDOW_UNRESOLVED`; an app whose windows are all on the dark panel refuses with `APP_SCREEN_OFF_LIT_PANEL` and is never sent to the system surface ([owner](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerAppScreenCapture.swift), [capture tests](../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/UnitTests/RunnerTests+AppScreenCaptureTests.swift)).

Rejected alternatives:

- **Largest window overall: rejected.** It guesses panel power from size.
- **Pruning the application tree by geometry: rejected.** A dark 466x678 window fits inside the inner panel's box, and a turned inner window does not.
- **Rooting the snapshot at the booked window: rejected.** The first full-panel SpringBoard window has no icons, and an app's keyboard lives in another window.
- **A device-wide panel cached in the runner: rejected.** It is stale after a fold.

Consequences:

- `runner.log` prints `AGENT_DEVICE_RUNNER_LIT_PANEL_WINDOW lit=<id>(<w>x<h>) windows=<n> outcome=<reason> frame=(…)`. `SYNTHESIZED_DISPATCH reference=` must equal that frame. Snapshot points are translated by that frame's origin, as for a placed iPad window, and a synthesized turn is about the lit panel's screen in the app's interface orientation, not the window's shape: an app beside the inner panel's 80 pt status strip still maps into the whole screen. `SYNTHESIZED_RECORD displayID=` must equal `lit=`.
- A recording keeps the panel that its `recordStart` named. The runner cannot read panel power, so it does not notice a fold during the recording: SpringBoard keeps windows on the panel that went dark, and later frames show that dark panel. Start a new recording after a fold.
- Open gap: on the folded home screen, XCTest reports the page icons with the inner panel's layout in both panels' windows. The Dock and the page indicator report the outer panel correctly.

## Amendment: a single-panel table read runs beside the capture (2026-11-16)

This amendment narrows the capture rule "first resolve the panel table" to devices known to be single-panel.
The display inventory caches each device's multi-panel verdict from its latest resolved table for the daemon's lifetime; an unresolved read does not change it.
When the verdict is single-panel, a `simctl` capture names no display, so the table read only supplies `displayRotation`.
That read then starts beside `simctl io screenshot` with a 2s budget, in both simulator sets.
A read still running 250ms after the image is written and the status bar is released is aborted, and the capture reports no rotation, as for an unresolved table.
A multi-panel device or a device with no resolved verdict keeps the read before the capture, so a fold still names the lit panel.
If a read beside a capture resolves to a multi-panel table, including one that refuses with `capture-panel-unidentified`, that capture has already gone out without `--display`. It takes simctl's implicit default and can be the dark-panel black image.
The capture then emits `apple_display_single_panel_count_stale` with a retake hint, and the resolved read replaces the verdict, so the next capture reads the table before it captures and names the lit panel.

Rejected alternatives:

- **A cached panel table: rejected.** The lit panel changes on a fold, and rotation changes without an agent-device command.
- **Waiting for the read without a bound: rejected.** Rotation is optional metadata and must not delay the image.

## Amendment: read a single live simulator display (2026-12-25)

This amendment limits the parallel table read and the scale probe to the standard capture path.
After a resolved table identifies one integrated panel, a local simulator in the default or a custom device set can use the live display for an unmasked, unnormalized iPhone or iPad screenshot at 1× or native density.
Use the frame's rotation and scale to save an upright image without a second CoreDevice read.

| Condition | Required action |
| --- | --- |
| The local runtime reads a display | Require one integrated panel. Refuse scoped tool and runner providers. Bind the reader to the selected developer directory, device set and exact device UUID. If the selected set is missing, never read from the default set. |
| A request uses the reader | Hold the simulator status-bar lock. Verify the boot and port inventory. Check each screen's power and the lit panel's scale. Copy only visible opaque pixels from a supported surface. Discard a frame if the surface, screen or orientation changes during the read. |
| The reader returns a frame | Check the sequence, byte limit, payload length and PNG signature. The reader enforces upright PNG dimensions. Keep paths on the host. Write only to the reserved destination. |
| The reader reports an unsupported surface layout | Skip that device and toolchain until a later simulator boot is observed. Check for that boot at most once every 60 seconds. |
| A read fails before the write | If the request is still active, use the standard capture path. On cancellation or a write error, stop. |

Starting two tools per capture costs more than reading and encoding the frame.
A cached frame or rotation can miss changes outside the session.
The guest compositor omitted content visible in Simulator.
The host display includes visible system chrome, including an idle Dynamic Island that some versions of `simctl` omit.
Report `simulatorCaptureSource` so callers can distinguish those images.
Normalized comparisons keep the standard path.

The standard path still resolves other panels and handles unavailable host features.

## Amendment: the snapshot bridge proves the panel of its own read (2026-12-26)

This amendment adds a narrow exception to the single reader of panel tables.
`packages/platform-apple/src/core/display-inventory.ts` still owns host panel selection and identity.
For a tree read, the Simulator snapshot bridge measures built-in panels only when the app's frame differs from the system app's frame.
It uses the measurement only to accept or refuse that capture. It does not select, cache, or report a panel.

A local AX point read always checks for a single built-in display and a known orientation before and after the read.
The app and system frames can match even when a second panel makes the point ambiguous.
The point read refuses that case. It does not select a panel.

The bridge accepts a secondary panel only when that panel is the sole lit panel and both frames prove the geometry.
A read that it accepts on a secondary panel, or a read that requires the full-screen proof, proves the same panel again, by display ID and quarter turn, before each continuation and before it returns the tree.
An ordinary read that starts on the primary panel does not check the geometry again.
A changed or ambiguous panel refuses the capture, and XCTest serves it.
A turned interface is served only when the app's first window spans the turned panel, so the bridge does not need the app's orientation.

The system app keeps the dark outer panel's box on an unfolded iPhone Duo, so that box alone refused every full-screen app.

Rejected alternatives:

- **A lit panel from the host with each request: rejected.** It costs a process launch and can be stale when the read starts.
- **A repeat of only the full-screen check: rejected.** After a fold, the app fills the primary panel and passes, but the tree comes from the inner panel.

Consequence: each capture that the bridge accepts on a secondary panel reads the panels again. A single-panel full-screen capture reads none.
In unfolded landscape, a fresh `currentOrientation` of the lit panel gives the size that the app's first window must span.
If the orientation is unknown, the bridge expects an upright window, so landscape is refused.
A letterboxed portrait-only app is refused.
In Split View on an iOS 27.2 iPhone Duo Simulator, both panes stay on XCTest.
AXRuntime reports the full panel as the frame of the primary pane's app, so the frames alone do not show the split.
The other pane is refused because its app is not the primary foreground owner.
The primary pane is refused by the app's first window.
Split View is a landscape layout there: portrait shows one full-screen app, and the bridge serves it.
Open gap: a runtime that shows Split View in portrait and reports the full panel for a pane would also leave only the first-window check.
