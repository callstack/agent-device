# ADR 0039: Pre-dispatch admission for resolved targets

## Status

Accepted.
This record owns the checks that run after an interaction target is resolved and before input is sent.
It narrows how [ADR 0011](0011-interaction-guarantee-contract.md) paths declare those checks. It keeps the frame rules of [ADR 0014](0014-session-ref-frame-lifetime.md), the plan rules of [ADR 0013](0013-unified-gesture-plans.md), and the dispatch ledger.
[#4456](https://github.com/callstack/agent-device/issues/4456) holds the migration plan.

## Context

Pre-dispatch checks let an action report success only when the intended control could receive the input. They reject a target that is still moving, a covered target, a point inside a system bar, and a control that a fading view still blocks.

These checks have no owner.
The moving-target gate runs only for runtime-resolved press and click; long-press, fill, hover and drag skip it.
Its waits ignore the request deadline and cancellation signal (`packages/command-runtime/src/commands/runtime-common.ts`).
Each new check adds its own loop, evidence carrier, clone patch and refusal reason. Recent proposals for iOS native readiness and Android system-bar bounds both did.
The state that decides the outcome is implicit: object identity between captures, closures, private side tables, and the `deferredSurface` baseline that one request leaves for the next.

## Decision

**One owner.** Command runtime has one admission step for resolved targets.
Every interaction whose target the daemon resolves calls it between resolution and the backend call: press, click, long-press, double-tap, hover, fill, and each endpoint of a target-authored drag.
The native-ref and direct iOS selector paths dispatch without daemon resolution, so admission does not apply to them. They keep their ADR 0011 path rows.
The static resolution guards (visibility, parent-owned touch point, covered annotation) stay with their shared owner and run first. Admission uses their result.

**Typed checks.** Admission runs an ordered list of checks over one evidence bundle. Today the list is motion, then the touch receiver read.
Each check returns pass, wait or refuse. A refusal has a typed reason; unknown geometry, a covered target, an ambiguous native binding and a native read failure stay distinct.
Each interaction's ADR 0011 path row declares which checks apply, their policy, and the maximum extra reads on the accept path.

**One loop, one budget.** All admission waiting happens in one loop. Its hard bound is the earliest of the request execution deadline, the result deadline and any intent cap.
The loop checks cancellation and the bound before and after every read, before every sleep, and immediately before dispatch.
Transition windows start once; a retry does not restart them.
The loop uses the observation engine in `packages/capture-kit/src/observe-until.ts` with a hard bound that no verdict or minimum poll count can extend. Other users of that engine keep its soft budget.
While only a live fact blocks, the loop polls that fact alone. When a fact or the geometry changes, the dependent checks run again on fresh evidence before dispatch.

**Evidence.** Platform facts reach admission as typed private evidence, owned by `packages/contracts/src/snapshot-private-evidence.ts`.
One operation builds, copies and remaps that evidence through projection and cloning. No check or store adds its own side table or clone patch.
A live probe result is separate evidence with its own producer, surface and generation. It never counts as part of an older capture.

**Cost.** A target is idle when no earlier mutation left a motion baseline in `deferredSurface`.
On the accept path, an idle target adds no capture or sleep.
The touch receiver read is the one exception to this rule ([#5367](https://github.com/callstack/agent-device/issues/5367)).
On an iPhone or iPad, simulator or physical, each press or click on a daemon-resolved element target gets one live hit test at the tap point, idle or not. The exceptions are under Receiver verdicts.
Long-press, fill and hover do not run the read, so their no-growth rule below holds.
Document order is not z-order, so no capture shows what covers the target. A live hit test can show it.
The read walks from the hit element up to the first element that holds the target, not the whole tree. When that element carries no identity of its own, the walk reads a bounded parent run past it — at most eight parent reads: the target's own overflowing child can hold the target's frame, and stopping there refused a press whose touch reaches the target (#5533). The run is reported apart from the walked chain and confirms the target only through a matching nonempty identifier at the target's own position within the capture band; a label alone never confirms it, because a common parent above an independent overlay can carry the target's label. Every entry below the matched target, in the chain and in the run, must be proven no accessibility element or be static text, or the run confirms nothing: a control there takes the touch itself. So an identified container whose accessible child is an image or another non-text element is still refused, as on main. The first accessibility element of the walk is the exception ([#5758](https://github.com/callstack/agent-device/issues/5758)): it hides its descendants from the snapshot, so it is what the snapshot lists for the touch. It confirms the target when it has the target's identifier, label and position. A common parent is a container, not an accessibility element, so it confirms nothing. An element that does not report which it is ends the search. Static text draws its inline links and buttons, so a hit on the captured parent text confirms them. The live hit must be static text with the same label, hold the captured text, and report no other identifier. The bound, the 128-element total, a failed probe read, or the deadline cut the run short: the reading answers with the chain and the partial run, so a truncated run still confirms the target when it reached it, and one that did not leaves the refusal the cover earned. The run costs at most eight extra bounded reads. They run before a press refuses under an unnamed cover (scrim, modal backdrop, plain overlay), and also on an uncovered press inside a larger unnamed view. There they added about 2 ms per press on a simulator, and the walk keeps reading ancestors past an element with another nonempty identifier even though the classifier cuts the run there; the physical-device cost of those reads is unmeasured.
Accepted limits: the read proves which element the snapshot would list, not which handler runs. A second control with the target's label and frame, and no other identifier, confirms the target. So does a nested control without an identifier that is hidden from accessibility and handles the press itself. Both hold with and without an oversized child. An independent text overlay that repeats the paragraph's whole text at the same position is taken for the paragraph, like a replacement control. A link that moved inside unchanged text also confirms, because the hit reports the text's frame and not the link's.
On a physical iPhone over Wi-Fi, the read took a median of 25 ms (max 30, N=13) against a median tap of 943 ms ([#5370](https://github.com/callstack/agent-device/pull/5370)).

**Receiver verdicts.** Another receiver refuses with `target_covered`. A nested touch control refuses with `target_not_hittable` instead, because revealing it is the recovery.
A read that cannot tell refuses with `target_receiver_unconfirmed`. A pass does not prove that the target receives the touch.
An app proven not to fill the screen is admitted without the read, since the hit test and the tap point are in different spaces. A failed proof refuses as unconfirmed.
When the snapshot marks the one unnamed switch inside a SwiftUI Toggle, a press or click on the Toggle is dispatched at that switch and gets two reads. The Toggle can be as wide as its row, and only the switch takes a tap. A hit on the unnamed switch cannot distinguish two Toggles. The first read is at the Toggle's own point and proves the Toggle by name, so an old ref refuses. The second read is at the switch and confirms it by position. If the second read reports the enclosing Switch instead, its nonempty identifier and frame must match the verified Toggle. A label alone can repeat across rows. A press with a hold can mean the row, so it keeps the usual point and one read.
Maestro replay taps resolved bounds by policy, so it skips the read. `find ... click`, replay steps that carry a target guard, and WebDriver and Revyl cloud sessions also run without the read.

**Unchanged rules.** Frame admission and its error precedence come first (ADR 0014). Ref expiry stays immediately before the leaf side effect.
Pinned replay and find targets, repeated-action plans and system sheets keep their current rules.
A refusal before any send reports `dispatched: no`. A failure after a send reports what the ledger recorded.

## Rejected alternatives

- **One stage for all input, with admitted-only backend signatures.** Raw points, native refs, coordinate gestures, and keyboard and remote input have no resolved target. The stage would add captures they do not need and break guarantees in ADR 0011, 0013, 0014 and 0031.
- **Path declarations alone.** Declaring order and cost in ADR 0011 shows the gaps but keeps two wait loops and two target matchers on the press path.
- **A fused native tap-if-authorized as the readiness design.** It can shorten the gap between read and tap on iOS. It does not help waiting on other platforms, and element hittability still does not prove that the point receives the input. It stays a separate optimization, adopted only when measured.
- **XCTest `isHittable` as the receiver read.** It resolves the element through a query over the app's tree, so the app's main thread works in proportion to the tree. On an iPhone 17 simulator (N=12, [#5370](https://github.com/callstack/agent-device/pull/5370)), it added 29 to 215 ms of app CPU per press. The hit test added 0.8 to 5.4 ms. `isHittable` also stayed true for a SwiftUI `List` button under a cover without its own accessibility element in the same hosting view ([#5981](https://github.com/callstack/agent-device/issues/5981)).
- **The AXRuntime hit test as proof of touch delivery.** The local Simulator bridge can identify the accessibility element at a point in the verified app process. A plain overlay can intercept the touch while this read still names the element underneath. The read alone cannot authorize dispatch or replace the runner's receiver check.
- **One more check for each new bug.** This is the current pattern; the paths keep drifting apart.

## Consequences and open gaps

The moving-target gate's waits move into admission. No other wait loop exists for these interactions.
Long-press, fill and hover gain the motion check, and their accept-path latency must not grow. A daemon-resolved double-tap already has the check through the press path.
Target-authored drag runs admission without the motion check. ADR 0011 marks its target stability as inapplicable, because re-pointing one endpoint would split the gesture plan.
On an iPhone or iPad, an idle press can detect an overlay that the app shows on its own timer. Other platforms keep this blind spot until they have a hit test at the same cost.
The read and the tap are separate runner requests, so an overlay that appears between them is not detected.
Coordinate presses skip the shared target check. The native-only simulator still requires a named receiver at the point, verified against the app capture and checked again immediately before dispatch.
The final native receiver read must finish within 100 ms, the same limit as the sender’s foreground read. Sender preparation finishes before this interval starts.
At both checks the simulator also reads the view at the panel point. The named element or its verified inner switch must occur in that view’s same-process ancestor chain, including the view itself. This lets a table cell receive a tap through its content view. For a SwiftUI Toggle with an identifier, the guest reads the label and the unnamed switch from that Toggle. Both probes at the switch point must match the inner switch by reference. A label match alone cannot authorize a contact. Missing evidence refuses the press.
On iOS 26.5 and 27.0 the extra read detected an accessibility-hidden sibling over a table inside the view controller. A transparent cover attached directly to the window escaped both reads. UIKit delivered the contact to the cover. The same limitation affected XCTest on iOS 27.0. A process receipt cannot establish which view handled the touch. This limitation is accepted for opt-in testing only. Default rollout remains blocked.
Known gap ([#5981](https://github.com/callstack/agent-device/issues/5981)): for a button in a SwiftUI `List`, a cover in the same hosting view can receive the touch while the hit test names the button. The read was the same for a cover that lets touches through, so it gave no reason to refuse. This was tested on iOS 26.2 and 27.1 simulators. The issue reports a missed cover on an iOS 27.0 simulator. Physical devices are untested.
Partial custom covers (#4347) can be detected at the tap point on an iPhone or iPad only. Safe regions for coordinate-authored trajectories stay open. Admission gives them a place but does not solve them.

Decision history: 2026-12-03, the cost rule gained the touch receiver exception ([#5367](https://github.com/callstack/agent-device/issues/5367)), because no capture shows z-order. 2026-12-04, the read extends to physical iPhones and iPads after hardware measurement. 2026-12-19, the walk reads a bounded parent run past an unnamed cover, so a target's overflowing child no longer refuses as covered ([#5533](https://github.com/callstack/agent-device/issues/5533)). 2026-12-27, the first accessibility element of the walk owns the touch, so label-only targets and links in text are confirmed ([#5758](https://github.com/callstack/agent-device/issues/5758)).
