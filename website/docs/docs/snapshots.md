---
title: Snapshots
---

Take a snapshot to read the UI as a structured tree and get refs (`@e1`, `@e2`, …) for the elements on
the current screen.

```bash
agent-device snapshot                    # Full accessibility tree
agent-device snapshot -i                 # Interactive elements only (recommended)
agent-device snapshot -d 3               # Limit depth to 3 levels
agent-device snapshot -s "Contacts"      # Scope to label/identifier
agent-device snapshot -i -d 5            # Combine options
agent-device snapshot --actions          # Name custom actions merged into elements (iOS)
agent-device diff snapshot               # Structural diff vs previous session baseline
```

| Option           | Description                                                                     |
| ---------------- | ------------------------------------------------------------------------------- |
| `--diff`         | Structural diff against the previous session baseline (alias for `diff snapshot`) |
| `-i`             | Interactive-only output                                                          |
| `-d <depth>`     | Limit tree depth                                                                 |
| `-s <scope>`     | Scope to label, value, identifier, or `@ref` ([Scope a snapshot](#scope-a-snapshot)) |
| `--raw`          | Full provider tree instead of the visible-first agent view                       |
| `--actions`      | Name the custom accessibility actions merged inside an element (iOS)             |
| `--observe-only` | Android ADB geometry without refs or session publication; local iOS/iPadOS refs without activation or foreground repair |
| `--force-full`   | Re-emit the full tree even when it is unchanged since the previous snapshot      |
| `--timeout <ms>` | Maximum wall-clock time for the snapshot command                                 |

`--actions` limits:

- Works on iOS simulators and physical iPhones and iPads. macOS and Android targets reject the flag.
- It names the affordances an element merged away (iOS `UIAccessibilityCustomAction`, React Native
  `accessibilityActions`), so a card whose reply/options controls are not separate elements still
  lists them.
- You can read the names but not trigger them. To use an affordance, go through the element's detail
  screen, find the same control exposed as a labeled element elsewhere, or tap by coordinates from
  its rect.
- Each merged element costs one accessibility round trip, so the pass is opt-in and capped. When it
  cannot read every candidate, the response says how many it read. A missing list on an unread
  element does not mean the element has no actions.
- You can't combine it with `--raw`. The CLI, the Node client, and MCP all reject the pair with
  `INVALID_ARGS` before touching the device.

## Android observe-only snapshots

Pass the serial of an ADB-connected Android device or name an open Android session:

```bash
agent-device snapshot --platform android --serial emulator-5554 --observe-only --json
agent-device snapshot --session my-android-session --observe-only --json
```

The result includes the display viewport and element bounds, without action refs or
`refsGeneration`. The read preserves the foreground, session baseline, and existing action refs.
It does not publish a session. Use a regular snapshot to obtain action refs.
Use the same daemon as the agent session to share its helper. Android Appium and `--diff` do not
support this operation.

## iOS observe-only snapshots

`agent-device snapshot --observe-only` reads the bound iOS or iPadOS app without activating it or
repairing its foreground state. An ordinary snapshot brings a backgrounded session app back and
discloses that with `targetActivation`; an observe-only snapshot refuses instead, so the screen is
left exactly as it was. The result still issues action refs and `refsGeneration` for the session.
Provider-owned sessions and `--diff` are unsupported.

The runner refuses with `OBSERVATION_UNAVAILABLE` (also named by `details.runnerErrorCode`) unless
the app reports `runningForeground` before and after the capture under one process identity. It does
not substitute SpringBoard or a presented system surface, and it refuses the same way when it can
read a system alert over the app. A success does not prove that no alert is present: an alert the
runner cannot read leaves the app tree as the answer. The host refuses with `COMMAND_FAILED` and
`details.reason: "observation-unavailable"` when a runner answers an observe-only request without
`observation` or with a `targetActivation` fact. Successful JSON includes:

```json
{
  "observation": {
    "mode": "observe-only",
    "activationPerformed": false,
    "appState": "runningForeground",
    "appStateSource": "xcuiapplication-state"
  }
}
```

This reports **XCUIApplication state, not verified foreground ownership**: XCTest can report that
state incorrectly when another app owns the screen ([#2696](https://github.com/callstack/agent-device/issues/2696)).
Observe-only results never carry `targetActivation`. Regular snapshots retain their existing repair
and disclosure behavior ([#2682](https://github.com/callstack/agent-device/issues/2682),
[#2694](https://github.com/callstack/agent-device/issues/2694)).

## Keep snapshots small and current

- iOS and Android produce the same kind of snapshot: visible elements first, refs you can act on
  now, and hints that point to hidden list content.
- Use `snapshot -i` by default in agent loops.
- On iOS, an accessible container, such as a React Native `Pressable` around a `TextInput`, hides the
  input from the accessibility tree. While the keyboard is visible, a snapshot adds the focused input
  under its container. The snapshot omits the input if something covers it or if the app window
  does not fill the screen, and can omit an input that fills only a small part of the container.
  A snapshot with `--actions` uses the private accessibility backend, which does not add the input.
- On tvOS, regular snapshots can mark the outer tile as focused when duplicate accessibility
  wrappers collapse. Use `snapshot --raw` to see which wrapper the app reports as focused.
- On Android, `snapshot -i` also keeps the title and message of a standard alert dialog, so you can see what its buttons confirm.
- With the Android snapshot helper, `snapshot -i` shows `[checked]` or `[unchecked]` on a tappable row whose only switch, checkbox, or radio has no line of its own. When a regular snapshot lists the control on its own line, `is checked` reads the state there.
- On iOS, when `snapshot -i` prints a list row and the button that fills it as one line, that line keeps the button's disabled and selected state. It keeps the button's value when the row has no value of its own.
- When the Android snapshot helper captures the tree, the `Page:` and `App:` lines (`appName` and `appBundleId` in `--json`) name the foreground application window: active or focused, at the highest layer, and not a system UI or keyboard window. After a failed `open`, for example, they name the launcher. An app other than the session app shows its package name in both lines. `androidSnapshot.foregroundWindowPackage` in `--json` carries it, and the session keeps its app. The UIAutomator fallback names the session app.
- On Android, repeating an unfiltered snapshot when nothing on screen changed (content or bounds) returns a short acknowledgement instead of the tree. `-i`, `-d`, `-s`, `--json`, and `--raw` always print full output. Add `--force-full` to get the full tree anyway.
- The default text output is a compact view for planning and targeting actions. It lists visible elements first and may collapse helper and accessibility noise. Use `--raw` or `--json` when you need the full provider tree. Keep `--raw` for troubleshooting, such as when you need the full off-screen tree that summaries abbreviate.
- Off-screen interactive content is collapsed into summaries that show only a few labels, such as `[off-screen below] 3 interactive items: "Privacy", "Battery", "About"`.
- If your target only appears in an off-screen summary, run `scroll <direction> --until <selector>` to stop on it, or `scroll <direction> --settle` to get the diff with fresh refs. See [Interactions](/docs/commands#interactions).
- When agent-device knows which container holds the hidden content, it shows the summary inside that scroll or list container, for example `[content above scroll-area hidden]` or `[content below list hidden]`.
- In a regular (non-`--raw`) snapshot, a listed element whose frame has no area is marked `[unmeasured]`: nothing confirms it is on screen. On iOS, a Flutter scroll view keeps its scrolled-out content this way. If the element is inside scrollable content, run `scroll <direction> --until <selector>` before acting on it.
- On an iOS device that serves `keyboard enter`, such as a local simulator, a regular text `snapshot` replaces the software keyboard's keys, QuickType bar, and dock buttons with one notice. When the capture measured the keyboard frame, the notice names the area the keyboard covers. To send Return, run `keyboard enter`. On other devices, such as cloud WebDriver iOS sessions, every key stays listed so you can press Return by its ref. `diff snapshot` output lists every key, and `--json` and `--raw` keep every keyboard node.
- On an Android device that serves `keyboard enter` and `keyboard dismiss`, such as a device connected over adb, a regular text `snapshot` replaces the software keyboard with one notice the same way. The notice covers every node of the input method's own window, including the back and switch-keyboard buttons it draws. Status bar, navigation bar, and app nodes stay listed. To send Return, run `keyboard enter`. To hide the keyboard, run `keyboard dismiss`. On an emulator, agent-device uses a headless test keyboard that draws nothing, so the notice appears only when you pass `open --no-test-ime`.
- Add `-s "<label>"` (or `-s @ref`) to limit output to one part of the screen. See [Scope a snapshot](#scope-a-snapshot).
- Add `-d <depth>` when you only need the upper layers of the hierarchy.
- If `snapshot -i -d <n>` reports no interactive elements at that depth, retry once without `-d` instead of taking more shallow snapshots.
- Take a new snapshot after any UI change before you reuse refs.
- On Android, right after navigation or a submit, snapshot capture retries trees that look stale for a short time, and `@ref` interactions refresh during that window. If `snapshot -i` still disagrees with the screen, trust `screenshot`, wait briefly, and take one fresh snapshot instead of looping on stale ones.
- If Android animations make runs flaky, run `settings animations off` before the run and `settings animations on` after it.
- On a device cloud, the provider's driver reads the tree. A screen that never goes still — a looping video, a live ticker, continuous animation — can make that read run out of time while `screenshot` still works. When the request is cancelled, agent-device stops waiting for the read, but the daemon and session stay alive, and the provider may keep reading and hold up that session's queue. A larger `--timeout` does not extend the read, and `settings animations` is not available on hosted WebDriver sessions.
- Run `diff snapshot` between UI changes to check what changed with less output. The first run
  records a baseline (`baselineInitialized: true` in JSON). Later runs print unified-style lines
  (`+` added, `-` removed, unchanged context) and update the baseline after each call.
  When a node gains or loses `[covered]` or `[unmeasured]`, the diff removes the old line and
  adds the new one. A change in position alone leaves the line unchanged.

## Example output

```bash
agent-device snapshot -i
# Output:
# Snapshot: 9 visible nodes (14 total)
# @e1 [application] "Contacts"
#   @e2 [window]
#     @e3 [other]
#   @e4 [other] "Lists"
#     @e5 [navigation-bar] "Lists"
#       @e6 [button] "Lists"
#       @e7 [text] "Contacts"
#     @e8 [other] "John Doe"
#       @e9 [other] "John Doe"
# [off-screen below] 2 interactive items: "All Contacts", "New List"
```

With Android Appium, `snapshot --json` includes `viewport: { "width": …, "height": … }` when the
driver can measure the display. These dimensions use the same coordinates as node rectangles and
are refreshed for each capture, including after rotation. Opening the keyboard can shrink the app's
content without shrinking the display viewport. An empty or sparse tree can still have a viewport;
when the measurements disagree or either measurement is unavailable, `viewport` is absent.

## Structured node fields (`--json`)

Every node in `snapshot --json` output carries `kind`, next to `type` when the platform reports one:

- `type` is the raw platform class, verbatim: `Button` / `StaticText` from XCUI, `android.widget.Button`
  from the Android hierarchy. It differs by platform for the same UI role.
- `kind` is the platform-neutral role shown in brackets in text output (`button`, `text-field`,
  `text`, `switch`, `link`, `tab`, …). It is the same on every platform and backend, in both
  `snapshot` and `snapshot -i`, so text and JSON output always agree on a node's role.

`kind` is resolved from the node's evidence, strongest first:

1. `editable: true` makes the node a text input. A text input class keeps its kind (`text-field`,
   `text-view`, `search`, `combobox`); any other class becomes `text-field`.
2. `heading: true` makes the node a `heading`.
3. A recognized `iosValueSemantics.role`, then a recognized `roleDescription` (`Tab`, `Tab List`,
   `Radio Group`, `Link`, `Menu`, …), names the role the app declared.
4. The native class, read in the backend's own vocabulary. On iOS, a `Button` inside a `TabBar` or a
   `SegmentedControl` is a `tab`, also when a scoped snapshot leaves the owning bar out.
5. A class with no known role keeps its own lowercase spelling.

The kinds are `activity-indicator`, `alert`, `application`, `audio`, `button`, `cell`, `checkbox`,
`collection`, `combobox`, `date-editor`, `dialog`, `document`, `footnote`, `form`, `group`,
`heading`, `image`, `key`, `keyboard`, `link`, `list`, `list-item`, `menu`, `menu-bar`,
`menu-item`, `navigation-bar`, `note`, `option`, `paragraph`, `picker`, `progress-indicator`,
`radio`, `radiogroup`, `row`, `scroll-area`, `scrollbar`, `search`, `segmented-control`,
`separator`, `sheet`, `slider`, `spinbutton`, `status`, `switch`, `tab`, `tab-bar`, `table`,
`text`, `text-field`, `text-view`, `timer`, `title-bar`, `toolbar`, `tooltip`, `tree`,
`tree-item`, `video`, `webview`, and `window`.

An iOS tab item carries `roleContext: { "tabOwner": "tab-bar" }` (or `"segmented-control"`): the
control that owns it, recorded before scoping so the item keeps `kind: "tab"` without its bar.

`kind` is the role only. State stays in its own fields (`selected`, `checked`, `enabled`, `focused`),
so a selected tab is `kind: "tab"` with `selected: true`.

```json
{ "ref": "e4", "type": "android.widget.Button", "kind": "button", "label": "Send code" }
{ "ref": "e40", "type": "Button", "role": "UIButton", "kind": "button", "label": "Continue to catalog" }
```

On iOS, `role` (when present) is the native AX class (`UIButton`), carried only on iOS nodes.
`kind` is the cross-platform role, present on every node on every platform.

A node the occlusion scan finds covered carries `interactionBlocked: "covered"`, and when the scan
can name what draws on top of it, `coveredBy` beside it: the cover's `kind`, its accessible `label`
when it has one, and its `rect`:

```json
{
  "ref": "e10",
  "kind": "text",
  "label": "Session health",
  "interactionBlocked": "covered",
  "coveredBy": {
    "kind": "group",
    "label": "Confirm catalog refresh",
    "rect": { "x": 41, "y": 327, "width": 320, "height": 248 }
  }
}
```

On TV web apps, the page hit test identifies the element over a control. If both appear in the
snapshot, `coveredBy.kind` matches the covering element's `kind`. For example, an editable HTML
input appears as `text-field`. If scope or filtering removes the input, the hit test still describes
it by its role or tag, such as `input`.

A persistent bar publishes `persistentBar: true`. Its `coveredBy.kind` is `tab-bar`, `toolbar`,
`navigation-bar`, or `bottom-navigation`. The cover can be identified by its type,
role, or subrole. Other covers use their presented role. For example, an alert's container may
publish as `group` with the alert's accessible name. When a scroll container of the covered node
reports hidden content toward the bar and its frame reaches beyond the bar on the bar-free side,
the bar also publishes `scrollCanReveal: true`: a scroll can reveal the node clear of the bar.

A `click`/`press`/`fill`/`find ... focus` refused on that node repeats the same description in
`error.details.coveredBy` and names it in `error.hint`. For a persistent bar, use a different visible target or inspect with a snapshot or screenshot
before retrying. Audit reports covered controls inside scroll containers, except a control or row
under a persistent bar marked `scrollCanReveal`.
`coveredBy` is diagnostic and has no
ref, so the cover is not an actionable target. It is absent when nothing nameable covers — an
anonymous container with no accessible name that is not a persistent bar, or a backend policy that reports only the boolean, such
as an Android replacement surface — and those refusals say only that the target is covered.

`role=` selectors (and `find role=...`) match the `kind` vocabulary: a node whose `kind` is `text`
or `text-field` always matches `role=text` / `role=text-field`, the bracketed word a snapshot
shows for that node. Two older spellings also match as deprecated aliases, each only on the node
that carried it: the raw leaf class (`role=statictext`, `role=edittext`, `role=searchfield`, …) and
the bracketed word snapshots showed before evidence-based `kind` (`role=button` on an iOS tab item
that now shows `tab`, `role=text` on a heading that now shows `heading`). So `role=linearlayout` never matches a `FrameLayout` row the way a
shared `group` alias would. Use the `kind` spelling in your selectors.

## Scope a snapshot

```bash
agent-device snapshot -i -s "Shipping address"
agent-device snapshot -s @e12
```

- `-s <text>` returns the subtree of the first node, in document order, whose label, value, or
  identifier contains the text (case-insensitive) and whose subtree still has content in the view
  you asked for. That node becomes the new root at depth 0.
- With `-i`, scoping to a layout container returns the actionable elements inside it, even when the
  container itself is filtered out.
- `-d` counts from the scope root.
- `-s @ref` scopes by that element's label from the last snapshot.
- When nothing matches, you get an empty snapshot, not the full tree.

## Truncated captures

`truncated: true` means the Android snapshot helper or the iOS Simulator accessibility bridge hit its
5000-node limit, or the web provider hit its own bound. On Android the limit applies before any `-s`
scope. The Apple runner does not return a partial tree: above its limit (50,000 nodes, or 5,000 with
`--raw`) the snapshot fails with a hint to scope it or take a screenshot instead.

Every backend walks the tree in document order, so what gets cut is what comes last: footers, tab
bars, items after a long list, even when they are on screen. The snapshot carries a warning when this
happens. Navigate or scroll so fewer elements render and snapshot again, and use `screenshot` as the
visual truth for the rest.

## Coordinates and viewport

`viewport: { width, height }` names the box the node rects are measured in. It uses the same
coordinate space and orientation as the rects, so you can scale and clip against the screen the
snapshot was taken on instead of guessing it from the largest rect.

- iOS reports the app window, so iPad Split View and a foldable panel do not inflate it.
- Android and Apple TV report the measured screen. Android reports it under `--raw` too, since the
  raw rects are measured on the same screen.
- The Tizen and webOS TV plugins report the page's layout viewport in CSS pixels, which is not the
  screenshot size: a webOS app at 1280x720 fills only the top-left 1280x720 of a 1920x1080 capture.
- It is absent when the capture measured no box: a macOS capture, whose rects are absolute in window
  space; a web or Linux capture, which reads a tree without reading a screen; and `--raw` on an Apple
  target.
- It is never reported as zero, and it is always the full size. Content-safe gesture bounds are
  separate.

For Android pixel units and density, see [Android node metadata](#android-node-metadata).

## Presented surface

`snapshot --json` reports `presentedSurface` — whether the capture saw a modal presentation over your
app's own content: `"presented"`, `"absent"`, or `"unknown"`. Read it instead of counting windows in
the tree to work out whether a sheet or alert was up.

- `"presented"` means the capture saw the presentation directly — a dimming view, an alert's own
  view classes, or an element typed as a sheet, drawer, alert, or dialog.
- `"absent"` is an earned answer, not a default. The capture checked every window it read and each
  one held only its own content. This is the answer you can act on, for example to confirm a tap
  dismissed a sheet.
- `"unknown"` means the capture could not tell, and it is not a hedge — it says the capture lacks the
  evidence absence needs. Absence is only reachable from a capture that reads UIKit class names, so a
  screen served by a backend that publishes none answers `"unknown"` even when nothing is presented.
  That is the private accessibility backend (`snapshotQuality.backend: "private-ax"`, which `--actions`
  asks for) and an Appium tree. Never treat `"unknown"` as `"absent"`.
- No capture backend on a physical iOS device publishes class names, so there the answer is
  `"presented"` or `"unknown"` and never `"absent"`.
- The field is absent entirely when the platform publishes no reading at all: Android, web, Linux,
  and macOS captures.

The answer describes the screen, not the view of it you asked for, so `--raw`, `-i`, `-d`, and
`--scope` all report the same value for one screen. Use `-i` or a `--scope` to keep the output small
and still trust the answer.

With `--scope`, the text output prints every ref pinned to its ref generation, such as `@e12-s42`, under one `Refs generation: 42` line. Paste the ref as printed into the next command. `--json` and `--raw` keep plain refs.

## iOS capture behavior

On a local iOS simulator, a `snapshot` with no app session can attach to the app already on
screen. See [Attach to the app already on screen](./sessions.md#attach-to-the-app-already-on-screen-ios-simulator)
for when it attaches, when it refuses, and what `close` does afterwards.

Regular iOS snapshots clip overflowing elements to their visible area and omit elements entirely
outside it, including system alerts at large text sizes. With `--json`,
`snapshotQualityNotes` can include `code: "regular-geometry-clipped"` with `clippedNodeCount`
and `droppedNodeCount`. You can continue using visible controls. Use `--raw` to inspect reported
frames before clipping.

A regular snapshot that can't present the screen fails with a typed `details.reason`, such as
`regular-node-outside-cumulative-clip`, and `details.index` names the node it refused. One capture
gets renumbered along the way, so `details.indexTree` tells you which numbering to read it in:

- `presented` — the tree this command publishes. A passing capture asked the same way lists that node
  at the same index.
- `acquired` — the tree an unscoped `snapshot --raw` lists, before any clipping.
- `runner-payload` — what the iOS capture published for the request. A passing plain `snapshot`
  publishes that tree at the same numbers; a passing `snapshot -i` compacts and renumbers it.
- `runner-quality-payload` — a quality-only tree no command lists. Match `details.frame` against a
  `snapshot --raw` capture to find that node.

On a simulator, `snapshotQuality.reasonCode: "bridge-fallback"` means the XCTest runner served a
healthy capture when the accessibility bridge was unavailable or inapplicable.

You can't pick the capture backend. On simulators and physical devices, `--raw` changes which
backends the XCTest runner tries.

- Regular (non-`--raw`) capture starts with the XCTest tree. When that comes back **sparse** for a
  screen XCTest cannot read, it retries with a query sweep and then a private accessibility
  backend. That backend also reads trees too deep for XCTest.
- Retries stop when the capture budget runs out, and you get the best result captured so far.
- A failed or partial capture is reported as such instead of looking like an empty UI. A
  **recovered** capture warns that it fell back to another backend; you can keep working from it. A
  **sparse** capture reports that no backend could read the screen and points you to `screenshot`
  plus coordinate taps. Use `--json` and read `snapshotQuality` for the state, backend, and reason
  behind **degraded** output.
- A **sparse** `snapshot` takes that screenshot for you and returns its path as
  `fallbackScreenshotPath`, so you don't need a separate `screenshot` command. Remote clients
  download the image to the local machine before returning that path. When the screen was
  reachable but published no accessibility content at all, the warning also names it as a likely app
  accessibility bug — assistive technologies get the same empty tree. Reasons that describe a limit
  of this tool instead (a refused or budget-exhausted capture) are not attributed to the app.
- `--raw` starts from the XCTest tree and keeps capture failures strict, so an XCTest
  accessibility error surfaces as an error instead of an empty tree.
- `--raw` returns the tree as captured, on whichever backend served it. It keeps the off-screen
  nodes, decorations, and structural wrappers that the default and `-i` views fold away, so a
  recovered raw capture shows the same hierarchy as a healthy one.
- `-d` still applies with `--raw`, where it counts traversal depth. `-i` narrows only the default
  view, so `--raw -i` returns the same tree as `--raw`.
- Private-accessibility recovery and `--actions` work on iOS simulators and physical
  iPhones and iPads.

## Android capture behavior

- Android snapshots need the bundled Android snapshot helper. The first snapshot checks for the
  helper APK and installs it if it is missing or outdated. If the helper is missing or fails, the
  error says so directly. In a source checkout, run `pnpm build:android` before verifying on
  Android.
- On local ADB sessions the helper stays running between captures, and
  `androidSnapshot.helperTransport` reports `persistent-session`. When that connection isn't
  available, the capture retries with a one-shot helper run. Set
  `AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION=0` to turn off the persistent helper.
- When Android exposes them, the helper captures every interactive window, so keyboard and system
  overlay nodes can appear next to the app's own tree. `androidSnapshot.captureMode` and
  `androidSnapshot.windowCount` describe what was captured.
- Regular ADB snapshots clip app rectangles to the visible area outside measured status and navigation
  bars, including launcher-owned navigation. A partially covered row uses its visible rectangle
  for taps; content wholly behind a bar is omitted. `--raw` keeps the reported bounds.
  Ref and selector taps still use the measured visible area when the ref came from a raw snapshot.
- Default and `-i` snapshots keep covered surfaces in the same window visible for diagnosis, and
  mark controls whose drawing order shows they are covered with `interactionBlocked: "covered"`, so
  selectors can't act on a stale React Native screen underneath. Such a node also carries a
  `coveredBy` description whenever the cover has a name, as
  [Structured node fields (`--json`)](#structured-node-fields---json) describes.
- Android 6.0 (API 23) doesn't report the drawing order of sibling views, so this check falls back
  to conservative behavior there, and `androidSnapshot.occlusionScanUnavailable: true` tells you so.
- `--raw` returns the tree as captured. It also keeps nodes Android marks invisible and stale
  application windows.
- With `--raw --json`, Android nodes include `importantForAccessibility` when the snapshot helper
  reports it. Both `true` and `false` are preserved. The field is absent when the value is unknown.
  A layout container can report `false` while its children remain accessible to TalkBack.
- `--raw` nodes carry four interaction facts that default and `-i` snapshots leave out. An absent
  field means the capture could not read it, not `false`:
  - `clickable`: the node accepts a tap.
  - `focusable`: keyboard or D-pad focus can land on the node.
  - `longClickable`: the node accepts a long press. Absent when an older snapshot helper served the
    capture.
  - `scrollable`: the node scrolls its content.

## iOS node metadata

On iOS, React Native controls can report role and state words in `value`, such as
`"checkbox, unchecked"`. Snapshot JSON and `get attrs` preserve that value and add `iosValueSemantics`
for recognized English encodings from Fabric or Paper. Its `source` is
`react-native-ios-value-heuristic`: an anonymous `Other` node with an identical literal value
cannot be distinguished from an RN control. Bare words on anonymous nodes, other languages,
and native-control values stay uninterpreted.

`iosValueSemantics.role` carries the interpreted role while `type` and native `role` retain
their original evidence. A recognized `iosValueSemantics.role` sets the node's `kind`. Boolean checked state fills a missing `checked` field; an explicit
native fact always wins. `iosValueSemantics.checked: "mixed"` never becomes `checked: false`.
Read explicit expansion and busy evidence from `iosValueSemantics.expanded` and `.busy`;
an absent expansion field means unknown, not collapsed. There is no general `expanded`
node field or expansion selector.

## Android node metadata

By default, Android bounds are physical pixels, as the accessibility tree reports them, and so are the points
`press`, `fill`, and the gesture commands take. `androidSnapshot.pixelDensity` on a helper capture
is the display's physical pixels per density-independent pixel (a 420 dpi phone reports `2.625`,
including any `wm density` override). An older helper omits it. To work in dp, set the Node.js
client's `coordinateUnit: 'dp'`: the daemon then publishes rects in dp and reads your points as dp,
and the response names its unit in `coordinates` (see
[Coordinate units](/docs/client-api#coordinate-units)). iOS already reports points, so iOS snapshots
have no such factor.

`androidSnapshot.missingRootWindowTypes` lists the `AccessibilityWindowInfo` types of windows the
helper listed but could not serialize, for example because the window's root was null or reading its
tree failed (`2` is an input method window); `windowCount` counts only the windows it did serialize. It is empty
when every listed window was read. When it names an input method window, the capture reports the
keyboard band as unmeasurable rather than absent. An older helper omits it.

The response-level `keyboard` field tells you what the capture observed:

- `visible` carries a `frame` observed by the producer in the same coordinates as node bounds.
  On iOS XCTest, it comes from the capture's complete pre-projection root snapshot, includes the input
  assistant bar, and uses the same coordinate normalization as the nodes.
- `derived` carries a `frame` inferred from a docked keyboard tree, with `derivation: "docked-tree"`. On iOS Simulator, the default snapshot includes the prediction strip when it sits directly above the keys.
- `visibility-only` carries a boolean `visible` from a provider probe, without a frame.
- `tree-rejected` means the full tree was checked with a usable viewport but could not establish a
  docked band. Its optional `visible` carries probe visibility. Projecting that tree does not retry
  the rejected geometry.
- `absent` means the producer explicitly established absence. On iOS Simulator, a complete snapshot can confirm dismissal when the inactive keyboard and its keys remain below the screen.
- `unmeasurable` carries a `reason` when the producer cannot establish a frame or visibility.

Appium iOS and Android snapshots include a visibility probe. Each capture, including a `wait` poll
or the capture before `fill`, adds one sequential probe with a 500 ms timeout. A timeout leaves the
probe unknown; it does not discard the tree. Appium iOS can also report a derived docked band during capture. Limrun iOS reports
the same keyboard observations as local iOS XCTest. Android Appium can derive the band when a tap resolves the tree's viewport.

On iOS XCTest, a complete scan of the root snapshot reports `absent` if it finds no keyboard.
With a known display frame, it also reports `absent` when all keyboard frames are outside the
display, unless the shortcut bar remains on-screen, in which case the result is `visible` with
the bar's frame. The scan ignores off-screen input assistant bars and keeps the full frame of a
partially visible keyboard. Without a known display frame, it does not filter off-screen frames.
A failed or timed-out capture does not establish absence. Missing keyboard nodes in a projected or partial tree never mean the keyboard is hidden. A positive probe establishes presence but
cannot locate the covered area. A negative probe establishes absence only when the tree also resolves
no docked band. Neither probe result overrides a resolvable docked tree. Element taps use measured or
derived frames to refuse an app target whose dispatched tap point is behind the keyboard. Keyboard
chrome and app controls hosted on the keyboard surface remain tappable; those app controls still
participate in settle observations.
Run `snapshot -i` again after ending editing before retrying a refused target.

Android Appium nodes carry the reported native package in `bundleId`.
Snapshot nodes can include `keyboardOwned`: `true` means the node belongs to the keyboard tap
surface, including app controls hosted there; `false` means capture evaluated the node and found
no membership. Both decisions survive filtering and scoping. An omitted field means membership
was not evaluated. On native XCTest captures, an `Other` node identified as
`SystemInputAssistantView` and its descendants belong to that surface even when the tree has no
`Keyboard` node. App controls in the assistant remain part of settle observations.
Android helper captures also mark each node of the input method window with `inputMethodWindow: true`.
The text snapshot folds only those nodes, so app controls the keyboard hosts stay listed.
Those nodes also report `keyboardOwned: true`, for any keyboard app.
So `audit snapshot` treats them as system controls, and the tap guard treats a tap on them as a keyboard tap.

The Android keyboard band is the input method window's bounds, the box around the area it takes
touches in. On Android 13 (API 33) and later the helper also checks that this area is one rectangle.
A floating keyboard's is not (the panel plus the gesture strip, with app content between them), so the
band is reported as unmeasurable and taps fall back to the tree's own keyboard check. Earlier releases
cannot report the area, so their bounds are used as they are.

Android ADB and Appium snapshot nodes carry `systemBar: "status"` or `systemBar: "navigation"`
when they belong to a recognized Android system-bar subtree. Membership stays on each node when a
snapshot omits its ancestors. The notification shade, including its clock/header, dialogs,
popups, and other SystemUI overlays have no bar membership. An absent `systemBar` means the
capture did not establish membership. Launcher-hosted navigation buttons carry `"navigation"` too;
taskbar app icons do not. Android package identity is available as `bundleId`.
You can read these fields in snapshot JSON and nodes returned by `get attrs` and `find`.

Android snapshot nodes and `get attrs` (including the digest response) carry the native
`selected`, `checked`, `heading`, `roleDescription`, `editable`, `password`, `hintShowing`,
`placeholder`, `selectionStart`, and `selectionEnd` facts whenever the accessibility tree reports
them. Explicit `false` and `0` are kept; an absent field means the fact was unavailable, not false.
`hintShowing` and `placeholder` need Android API 26 or later, `heading` API 28 or later.

On iOS, the Apple runner publishes native `checked`, `password`, and `editable` facts when available,
including on Limrun. The Simulator accessibility bridge and Appium also publish these facts. macOS runner snapshots publish the
same native facts.

- `selected` is the accessibility selected state an app sets on a control — the active bottom-tab or
  segmented-control item, or the chosen row of a list. Android reports it explicitly as `true` or
  `false`; an older helper APK omits the field, which means the answer is unavailable rather than
  unselected. Snapshot text marks the node `[selected]`, and `is selected`, a `selected=true`
  selector, and a Maestro `selected:` qualifier all match on it.
- `checked` is the checked state of a checkable control — a switch, a checkbox, a radio button, or a
  view an app marked checkable. Android reports it as `true` or `false` on those nodes only; a node
  that cannot be checked, or an older helper APK, omits the field. The exception is `snapshot -i`,
  where a tappable row can carry the state of its only control. Snapshot text marks the node
  `[checked]` or `[unchecked]`, so a toggle that reads as plain text is one Android did not report as
  checkable. On iOS and macOS, native switches, checkboxes, radio buttons, and toggles
  carry `checked` when their native value reports a boolean state; an unavailable or unrecognized
  state stays absent.
- `editable` is the native text-entry capability when available. `is editable` returns false for a
  disabled node, even when `editable` is true. Otherwise it uses the published fact, including
  explicit false, and falls back to the platform type only when the fact is absent. Android
  Appium leaves `editable` absent when the source does not report it.
- `password` identifies secure text entry. On iOS and the macOS runner, native secure fields report
  true and ordinary native text-entry fields report false. Android carries the reported native
  password flag.
- `heading` is the accessibility heading flag an app sets on a node, the way React Native's
  `accessibilityRole="header"` does on a plain `View`. The Android helper publishes true for a
  heading; on iOS, Appium publishes true from the `Header` trait, and preserves an explicit true
  or false when reported. A backend that does not publish this fact leaves it absent.
- `roleDescription` is the localized role description an app sets beside the native class, verbatim
  (React Native writes `Tab`, `Tab List`, `Radio Group`, `Link`, `Menu`), when the class alone would
  not say what the control is. The `type` stays the class; `kind` uses a recognized description.
- `value` contains an Android text field's content, including custom controls that report they are
  editable. Static labels carry text in `label` and have no `value`. Saved selectors and replay
  scripts that use `value=` for static labels no longer match; change them to `label=`.
  `value: ""` means the field
  reports empty text or `hintShowing: true`; an absent `value` means no field text was reported.
- `placeholder` carries the hint separately, whether the field is empty or filled. A field showing
  its hint reports `hintShowing: true` and `value: ""`; a field without a hint omits `placeholder`.
  With Appium, when hint state is unavailable, reported field text is preserved even when it equals
  the placeholder, and `hintShowing` stays absent. iOS nodes carry the same fact from the field's
  `placeholderValue`, on every producer (the XCTest tree, the Simulator AX bridge, and the runner's
  private-AX reader). XCTest reports an empty field's placeholder as its `value` too, so a `value`
  equal to `placeholder` is either an empty field or one holding exactly that text; equality alone
  cannot tell them apart.
- `selectionStart`/`selectionEnd` are accessibility selection offsets. They are independent of
  `editable` (read-only selectable text exposes them too), they are not a character count, and
  they do not prove that a masked or secure value equals expected text.
