import {
  DEFAULT_SCROLL_UNTIL_PASSES,
  SCROLL_UNTIL_MAX_PASSES,
} from '@agent-device/contracts/scroll-command';

export const gestureHelpTopic = {
  summary: 'Full multi-touch gesture shapes and platform quirks',
  body: `agent-device help gestures

Full command shapes and platform quirks for touch/pointer gestures beyond scroll/swipe. A swipe is a fling, so content can coast past the swipe distance. For a small, controlled scroll, use gesture pan with a longer duration. The app determines the final offset. Pull to refresh is agent-device scroll refresh. Read this when a task needs multi-touch, a repeated gesture series, or exact per-platform verification.

Shapes:
  agent-device longpress 300 500 800
  agent-device longpress @e12 800
  agent-device swipe 320 500 40 500 --count 8 --pause-ms 30 --pattern ping-pong
  agent-device gesture pan 200 420 0 -80 500
  agent-device gesture pan 200 420 80 -40 700 --pointer-count 2
  agent-device scroll down --until 'id=submit'
  agent-device gesture fling right 200 420 180
  agent-device gesture pinch 2 @e17
  agent-device gesture rotate 35 200 420
  agent-device gesture transform 200 420 80 -40 2 35 700
  agent-device gesture tap 80 300 200 450 310 600 --count 20 --pause-ms 100
  scroll <dir> --until <selector> repeats scroll-and-check passes until that element is on screen, then stops: one request instead of a scroll-then-snapshot loop, and it stops on the target rather than overshooting it. It reports the passes it spent. On Android through the on-device helper, a vertical pass without an amount, --pixels or --duration-ms travels up to 7/8 of the visible list, capped at 0.8 of the viewport, when no sibling overlaps the list. Vertical searches compare repeated captures of descendants in the selected scroll container and fail when those captures show no progress. If no container is found, they compare the visible tree. On iOS, scroll down --until continues past a match behind a measured or tree-derived keyboard frame when the match is in a list with hidden content above or below; if it stops with the match still covered, it fails with tap_keyboard_occludes_target. A fixed control behind the keyboard ends the search. It is refused on top/bottom, which already stop themselves. The default limit is ${DEFAULT_SCROLL_UNTIL_PASSES} gestures. For a longer list, add --max-passes <n> (1–${SCROLL_UNTIL_MAX_PASSES}); it requires --until. Large pass budgets can hit the 90-second request timeout; inspect the current screen and continue with another search if that happens. scroll refresh is pull-to-refresh: one slow pull down. On Android and iOS, it starts inside the scroll container when the current snapshot identifies one. It refuses with reason scroll_refresh_not_at_top when content is hidden above (scroll top first).
  longpress accepts coordinates, @refs, or selectors; prefer @ref/selector, coordinates only as a fallback. Duration and gesture scale/center are positional. gesture pan is one finger by default; add --pointer-count 2 for a parallel two-finger pan. Add --hold-ms <ms> to gesture pan to hold the contact at the start point before moving, for drag handles that activate after a long press when the handle has no @ref; like gesture drag, the held pan works on Android touch devices and iOS/iPadOS and other backends refuse it before touching the screen. Keep count/pause/pattern on one swipe: --count (cap 200), --pause-ms (cap 10000ms), --pattern ping-pong; the combined swipe/pause schedule is capped at 60000ms.
  For repeated iOS smoke checks: press <x> <y> --count <n> --jitter-px <n> for tap series, swipe <x1> <y1> <x2> <y2> --count <n> for fling series. gesture tap touches 2 to 5 distinct points and holds them for --hold-ms (default 50, min 16); --count repeats the same contacts (cap 200) with --pause-ms between, the series must fit 60000ms counting about 500ms per repetition, and a repetition costs about 450ms on a physical iPhone. Use press for one finger. For repeated keys (PIN pad), enter the plan in one command: press @e13,@e14,@e15,@e16 (2 to 16 refs, one press per key, a repeated ref presses the same key twice, click takes the same form); the whole plan resolves and admits against the current frame before the first press, key 1 expires the frame, later keys tap where the snapshot showed them, so re-snapshot and rebuild the plan when the screen can move between keys; a later key that refuses carries details.dispatchedSteps counting the keys already sent, --interval-ms sets the key delay, and --count/--hold-ms/--jitter-px/--double-tap apply to every key.

Platform quirks:
  If rotation stops repeated iOS presses, inspect the screen before continuing with the remaining presses.
  Cancellation during gesture dispatch returns COMMAND_FAILED with details.reason=request_canceled. Repetition pauses are interruptible.
  iOS transform/pinch/rotate use private XCTest synthesis for a continuous two-finger pan/scale/rotation path; verify app metrics instead of assuming requested values map exactly to recognizer output. A gesture tap of three or more fingers can trigger iOS system gestures (undo/redo, the edit menu) and fast repeats can trigger double-tap recognizers, so verify app state; iOS touches the contacts down and lifts them together; Android touches them down up to 8ms apart and lifts them 8ms apart in reverse order.
  Android transform injects a geometric two-finger path; app recognizers may report non-exact pan/scale/rotation -- verify semantic app state or coarse per-component effects instead of exact numeric deltas unless the app exposes stable metrics. If Android needs exact values, prefer isolated gesture pan --pointer-count 2, gesture pinch, or gesture rotate over one combined transform:
    agent-device gesture transform 200 420 80 -40 2 35 700 --platform android
    agent-device wait text "pan changed yes" 3000 --platform android
  tvOS coordinate pan and fling preserve only the dominant direction as a remote swipe; authored endpoints and duration are not preserved.
  Gesture planning prefers the active-app frame; a backend without a gesture viewport resolver falls back to the visible snapshot union, which can be less accurate near edges.
  Rare iOS accessibility gap: a row shown disabled/hittable:false where press reports success but no UI change, or a collapsed composite control with no child refs -- run snapshot -i --json, compute the target center from rects, press x y, then diff snapshot -i. Coordinates are fallback-only; document why you used them.
  Drag to reorder or drop: gesture drag @e12 @e40 holds the source (800 ms by default; positional sourceHoldMs overrides it), moves, and releases on the destination. Its source and destination are refs or selectors, not coordinates; for a coordinate hold-then-drag, use gesture pan <x> <y> <dx> <dy> [durationMs] --hold-ms <ms>. swipe and fling never hold, so they do not start a reorder.
  Authored path: gesture path '{"durationMs":1000,"samples":[{"offsetMs":0,"point":{"x":100,"y":160}},{"offsetMs":400,"point":{"x":100,"y":300}},{"offsetMs":800,"point":{"x":100,"y":160}},{"offsetMs":1000,"point":{"x":100,"y":160}}]}' moves one contact through 2 to 256 timed samples, so it can reverse, pause, or curve where pan only goes straight. Offsets start at 0, strictly increase, and end at durationMs; a repeated point at a later offset holds the contact. It works where gesture drag works, such as Android touch devices and iOS/iPadOS. The SDK and MCP take the same object as kind: 'path' input.
  On mobile, after scroll, swipe, or gesture swipe, the next read waits for two captures to agree; web and desktop targets do not wait. A scroll --until, top, or bottom that reports passes: 0 sent no gesture and adds no wait of its own; a wait owed by an earlier gesture still applies. A caller whose own polling verifies the screen adds --no-post-gesture-stabilization to skip that wait; a directional scroll then also skips its movement check.
  Add --settle to swipe or any supported gesture kind to wait for the UI to go quiet after the final repetition. A settle diff compares with the last observed tree. If settle is inconclusive, the action result stays available. Run snapshot -i if the response lacks the ref you need.
  On Android, press --double-tap and click --double-tap send both taps in one device-side gesture through the snapshot helper.

macOS:
  Context menus are secondary clicks, not long presses: agent-device click @e66 --button secondary --platform macos, then snapshot -i.
  For fast desktop list traversal, prefer fixed pixel wheel steps and batch them when no snapshot is needed between passes:
    agent-device scroll down --pixels 200 --duration-ms 50 --platform macos
    agent-device batch --steps '[{"command":"scroll","input":{"direction":"down","pixels":200,"durationMs":50}},{"command":"scroll","input":{"direction":"down","pixels":200,"durationMs":50}}]' --platform macos`,
};
