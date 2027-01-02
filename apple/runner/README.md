# agent-device iOS Runner

This folder contains the lightweight XCUITest runner used to provide element-level automation for Apple-family targets.

## Intent

- Provide a minimal XCTest target that exposes UI automation over a small HTTP server.
- Allow local builds via `xcodebuild` and caching for faster subsequent runs.
- Support simulator prebuilds where compatible.

## Status

Current internal runner for iOS, tvOS, and macOS desktop automation.

Protocol and maintenance references:

- Protocol overview: [`RUNNER_PROTOCOL.md`](RUNNER_PROTOCOL.md)
- TypeScript client: [`../../packages/apple-runner/src/index.ts`](../../packages/apple-runner/src/index.ts)
- Swift wire models: [`AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+Models.swift`](AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+Models.swift)

## Host App Files

`AgentDeviceRunner/AgentDeviceRunner/` is the host app the runner's XCTest bundle launches.

- `AgentDeviceRunnerApp.m`: the shipped host. The npm package ships it as build input, so it holds
  no test code: the plain title screen, the scene delegate, and the two hooks below.
  `+agentDeviceRootViewControllerClass` and `-agentDeviceWillAttachToWindow:` reach the fixture
  host by class name, never by symbol, so the packaged project builds with the fixtures file absent.
- `AgentDeviceRunnerAppFixtures.m`: the fixture host, `AgentDeviceRunnerFixtureViewController`.
  Every `--agent-device-*` launch-argument screen the `UnitTests/` suites drive lives here. It
  compiles only under `AGENT_DEVICE_RUNNER_UNIT_TESTS` and the npm packager drops it, so a user's
  host app carries no fixture screen. A class rename must update the host's lookup.

## UITest Runner File Map

`AgentDeviceRunnerUITests/RunnerTests` is split into focused files to reduce context size for contributors and LLM agents.

- `RunnerTests.swift`: shared state/constants, `setUp()`, and `testCommand()` entry flow.
- `RunnerTests+Models.swift`: wire protocol models (`Command`, `Response`, snapshot payload models).
- `RunnerTests+Environment.swift`: the listener port and token the daemon passes (`RunnerListenerConfiguration`).
- `RunnerTests+Transport.swift`: TCP request handling and HTTP parsing/encoding.
- `RunnerHttpRequestFraming.swift`: request-head admission (token, route, length limits).
- `RunnerListenerToken.swift`: the per-launch listener token.
- `RunnerTests+CommandDispatch.swift`: the dispatch entry (`executeAccepted`, `executeDispatched`),
  its recovery loops, target preparation, and recorded-failure conversion.
- `RunnerTests+CommandExecution.swift`: the prepared-command switch (`executeOnMainPrepared`).
- `RunnerTests+GestureExecution.swift`, `RunnerTests+ScrollDragExecution.swift`,
  `RunnerTests+TypeExecution.swift`, `RunnerTests+SnapshotExecution.swift`: per-family command
  execution.
- `RunnerTests+Lifecycle.swift`: activation/retry/stabilization and recording lifecycle helpers.
- `RunnerTests+Interaction.swift`: tap/drag/swipe/type/home/rotate/app-switcher helpers.
- `RunnerTests+Navigation.swift`: back/navigation-control helpers.
- `RunnerTests+Snapshot.swift`: fast/raw snapshot builders and include/filter helpers.
- `RunnerTests+SystemModal.swift`: blocking system modal detection and modal snapshot shaping; the
  platform's modal host (`SystemModalHostPolicy`) lives in `RunnerTests+BlockingSystemModalResolution.swift`.
- `RunnerTests+ScreenRecorder.swift`: nested `ScreenRecorder` implementation.
- `UnitTests/RunnerTests+<Source>Tests.swift`: the `AGENT_DEVICE_RUNNER_UNIT_TESTS` tests for each
  source file. The packaged runner source omits this directory.

### Busy keyboard regression tests

Run `testKeyboardEnterPressesReturnWhileTheAppIsBusy` and
`testKeyboardPressSendsShortcutWhileTheAppIsBusy` with the simulator software keyboard enabled.
Before you boot a throwaway simulator, save the current hardware-keyboard preference:

```sh
keyboard_preference=$(defaults read com.apple.iphonesimulator ConnectHardwareKeyboard 2>/dev/null) || keyboard_preference=absent
defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool NO
```

After the tests, restore the preference in the same shell, including when the tests fail.
If the key was absent, delete it:

```sh
if [ "$keyboard_preference" = absent ]; then
  defaults delete com.apple.iphonesimulator ConnectHardwareKeyboard
else
  defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool "$keyboard_preference"
fi
```

If the software keyboard does not appear, the tests fail instead of skipping.
The Enter test checks the fixture's `Return while busy` label and keyboard visibility after submission.
The shortcut test checks that Shift-A types `A` before the busy animation ends.

## Snapshot Strategy

iOS snapshots have two explicit public capture modes:

- full/raw snapshots use recursive XCTest snapshots for rich hierarchy and diagnostics;
- interactive snapshots filter the same visible tree down to agent-facing refs.

Some iOS apps expose accessibility trees that lower-level AX services can inspect but XCTest cannot
serialize reliably. In those cases interactive snapshots may return a sparse root quickly, while
full snapshots preserve the XCTest error. A penalized iOS Simulator or iOS physical device can
recover through private AX, which also reads past the AX server's per-request depth limit that
makes a deep tree fail with `kAXErrorIllegalArgument`. tvOS, visionOS, watchOS, and macOS have no
non-XCTest semantic backend and do not penalize the channel. See
[`../../docs/adr/0004-ios-snapshot-backend-strategy.md`](../../docs/adr/0004-ios-snapshot-backend-strategy.md)
for the backend boundary and future simulator AX-service direction.
Presentation and geometry contracts are in
[`../snapshot-presentation/README.md`](../snapshot-presentation/README.md).

### Capture plans

The raw diagnostic plan derives from `SnapshotBackendKind.supportsRawProjection`, not from a manual list.
Thus, a backend with no hierarchy to return, such as the query sweep, cannot serve a raw plan.
The raw plan keeps tree-first error propagation.
The regular plan carries its umbrella deadline into the query-sweep and private-AX tiers.
When the budget is spent, later tiers stop.

### XCTest accessibility channel policy

These events penalize the XCTest accessibility channel for that bundle for a bounded window:

- A slow XCTest acquisition above the three-second threshold.
- A timed-out XCTest tier.
- System-modal work that the watchdog abandoned.
- A regular-plan query-sweep timeout. The plan also refuses the partial capture.

Under a penalty, regular plans derive the next step from backend traits (`effectiveSnapshotCapturePlan`).
If a runnable non-XCTest backend exists, they defer to it.
If none exists, they run a short XCTest probe instead of the full tree slice.
No current runner reaches that state: only iOS runners penalize the channel, and every iOS runner has private AX.
A recovery probe is due thirty seconds after the penalty starts, and thirty seconds after each probe starts.
A regular plan with a due probe runs the bounded tree before the independent backend, in the same capture.
A failed recovery probe does not change the penalty deadline, because its short slice gives no new evidence about the channel.
A completed tree probe clears the penalty early only when its acquisition fits the probe slice and its quality is accepted.
Plans without an independent backend probe on every capture.
Explicit backend pins and the raw plan keep their order.
The plan deadline and the abandoned-main-thread-work gate apply to every attempt (#1105, #1156, #2621, #3844).

The runner starts no XCTest main-thread work after it answers a command.
Probe work that outlives its slice belongs to the capture that started it, so that response reports a busy main thread.
Every bounded main-thread dispatch that outlives its slice counts as occupying the main thread.
Thus, if a viewport read takes too long, the plan skips the sweep instead of queueing it.

The tree tier reads the viewport after the root snapshot.
A live window read resolves `app.windows` again, and each resolution snapshots the whole app.
On a heavy web view, the list, `exists`, and `frame` reads took 7.4 s together.
Thus, the viewport is the root snapshot's first usable window, if that window is exactly the full-screen proof frame at the origin (`RunnerFullScreenProofFrame`).
That frame is the screen AXRuntime reports the target filling or, when the AXRuntime probe proves nothing, the sole XCTest screen.
Any other window keeps the live read, because a snapshot frame is in window content space (see Screen space).

Private-AX fallback keeps the viewport authority it acquired.
When a penalty suppresses the XCTest viewport read, its root-derived box does not establish a screen origin.
Exception: if the root is exactly the full-screen proof frame at the origin, the box is `reported` (`RunnerFullScreenProofFrame`).
The proof frame comes from the AXRuntime probe. The probe reads two frames. It adds no XCTest tree read and does not change the channel budget.
When AXRuntime reports the target as the primary app that fills the screen, the proof frame is that screen frame. A windowed or not-primary result gives no proof frame.
When the probe proves nothing, the proof frame is the sole XCTest screen in native portrait points. On a physical device, the probe always proves nothing, because AXRuntime reports no app to the runner. No window smaller than the screen can equal that frame.
`XCUIScreen` is main-actor isolated, so snapshot preparation reads the sole screen on main, once per command (`soleDisplayPortraitSize`), and hands it to the private-AX tier in `SnapshotCaptureTarget`. The tree tier reads its viewport on main and reuses that read. A request that names a lit panel skips the read, because its plan has no private-AX tier.
The payload carries any remaining uncertainty.
In landscape, the root is in interface space and the screen frame is in native portrait space, so the root stays `derived`.

A failure that XCTest records ends `testCommand` when the main-thread block that recorded it returns, whatever `continueAfterFailure` says.
Mute XCTest's AX-server rejection in both fetch wordings, so XCTest does not record it.
Then the runner session continues and keeps its per-bundle penalty and depth memory.

### Screen space

`XCUIElement.frame` and the app-anchored `XCUICoordinate` use screen space on a placed iPad window.
`XCUIElementSnapshot.frame` uses window content space.
Capture-plan responses retain `reported`, `derived`, or `missing` viewport evidence through outcome stamping.
Only `reported` establishes the screen origin for capture-derived input.
An unanchored capture remains readable, but its element mutations refuse with `window-origin-unknown` and `dispatched: no`.
The labeled alert acquisition (`--label`) normalizes its reported button frame from the modal host window's content space into the screen's space, using the resolved modal host window's origin exactly once, before the frame is compared to the live frame and handed to the tap.
It never uses the underlying app's origin, and a window frame that cannot answer translates nothing rather than inventing an origin.
The text-entry probe owns one screen box, `ResolvedTextEntryInput.frameOnScreen`.
A command reads the vector from the resolved window's box once, when it builds its target.
The readiness retap reads the vector again on its own branch.
The vector is `TextEntryContentTranslation` (`known`, `none`, or `unknown` when the read failed), with no default.
Thus, a failed read never counts as full screen.
`frameOnScreen` is nil without a snapshot (#3060) or with `unknown`.
When it is nil, the focus tap dispatches the caller's own point, and the refresh point, the caret tap, and the readiness retap dispatch nothing.
Probe matching compares `frameOnScreen` when it is present. When it is nil, probe matching compares the live `element.frame`, because a comparison dispatches nothing.

The synthesized-gesture route compares the AXRuntime frame of the primary app with the frame of the system app (`RunnerFullScreenEvidenceFromForeground`).
When XCTest cannot resolve the window, an iPad app that proves it fills its sole screen may use that screen as its gesture reference frame.
An app that does not prove it still requires a window.
A window-routed simulator HID contact normalizes its point against the window's own screen, which the resolver answers beside the display ID (`RunnerResolveWindowScreen`).
An attached independent display makes the sole-screen read refuse while a resolved window still names its own display, so a resolved tap keeps working there.
Non-integrated displays actively cloning another display (such as USB screen capture or AirPlay mirroring) are ignored by sole-screen selection, so the sole integrated screen still resolves while recording or mirroring.
Without a resolved window the contact keeps the cached sole-screen read above, and a turned app takes the routed box only on a portrait turn: a turned point rotates against a panel basis first, so it refuses without one rather than dispatch axes it cannot turn.
When no read gives a usable box, the contact refuses and sends nothing: it never normalizes against another display's size.

## Protocol Notes

- The daemon posts JSON commands to `POST /command` on the runner's local HTTP listener, with the
  per-launch listener token on every request. See `RUNNER_PROTOCOL.md` for binding, token, and
  framing rules.
- The runner responds with a JSON envelope shaped as `{ ok, data?, error? }`.
- The protocol is internal to `agent-device`; when adding or renaming commands, update both wire models and the protocol tests/docs in the same change.
