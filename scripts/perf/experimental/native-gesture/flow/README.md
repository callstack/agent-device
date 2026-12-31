# Native simulator scroll and press

Four consecutive CLI flows passed on one disposable portrait iPhone 17 running iOS 27.0.
Each run started a new daemon. The last run started with application accessibility disabled.
The runner stayed uninstalled and testmanagerd was idle at both boundaries.
The xcodebuild shim allowed only version queries.

## Reproduction

Build the checkout with `pnpm build`. Use a new disposable simulator.
Run `bash build.sh` here and install FlowFixture.app on that simulator.
From the checkout root set `U` to its UDID and use an empty private state directory.

```bash
export AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY=1
state=$(mktemp -d)
export SIMCTL_CHILD_DYLD_PRINT_LIBRARIES=1 SIMCTL_CHILD_DYLD_PRINT_TO_FILE="$state/images.log"
flow() {
  node bin/agent-device.mjs "$@" --platform ios --udid "$U" --session nativeflow --state-dir "$state" --json
}
flow open dev.agentdevice.flowfixture27
flow snapshot
flow scroll down --until 'id=row-24'
flow press 'id=row-24'
flow snapshot
flow close
node bin/agent-device.mjs daemon stop --state-dir "$state"
```

Check the fixture's Documents/trace.jsonl for the current launch PID.
Row 24 was absent initially. Two drags each moved about 547 points with no deceleration.
All four traces show exactly three down/up pairs, no cancellations, and one selection of row 24.
The final snapshots read `Selected 24`.

Check images.log by process ID. The four snapshot bridges and 24 input processes
loaded zero XCT or XCUI images. The fixture itself loaded XCTTargetBootstrap even
when launched directly with simctl. A separate positive control loaded
XCTAutomationSupport and the log showed it, XCTestSupport and XCTTargetBootstrap.
These checks cover the automation processes. They cannot exclude all OS activity.

## Controlled travel and refresh

Before launch, write `refresh` without a newline to the fixture's
`Documents/scenario`. Open the fixture at the top of the list.
Run `flow scroll refresh`. Check for one `refresh` event, a header
that reads `Refreshed`, and no `selected` events. A command success
alone does not prove that the control fired.

Run `flow scroll down --duration-ms 400`. Check the touch timestamps.
The duration sets the travel interval. The helper also waits for the app
before travel and before lift. The default travel interval is 400 ms. Earlier measurements below used 250 ms.
The refresh command requests 1200 ms by default.

## Limits

On the first activation during development the initial interactive capture warned
that the app server was unavailable. The next explicit snapshot succeeded.
The press path requires a named receiver and can refuse complex or ambiguous hierarchies.
Accessibility cannot prove that a transparent or inaccessible overlay passes a touch.
The original iOS 27 flow requires matching down and up delivery receipts.
See the iOS 26.2 section for the lift-only exception.

## Extended flow on iOS 27.0

Use the disposable iPhone and the CLI above. For timing, unset the two
SIMCTL_CHILD_DYLD variables. Start a new daemon for each arm.
Run the following searches in order. After each search, press the same
identifier and check the selection in a new snapshot.

| Direction | Row | Passes | Control (ms) | Named owner (ms) |
| --- | ---: | ---: | ---: | ---: |
| down | 4 | 0 | 2463 | 1450 |
| down | 24 | 2 | 5860 | 4574 |
| down | 48 | 3 | 7695 | 5828 |
| up | 22 | 3 | 7844 | 5632 |
| up | 1 | 2 | 6585 | 4403 |
| down | 33 | 3 | 8346 | 5635 |
| up | 5 | 3 | 7823 | 5835 |

Each time is the sum of CLI wall times for search and press. Both arms
used the updated contact observer. The control used the TypeScript build
at f83f158f0d. Both selected all seven rows with one down/up pair per
pass and per press. The median fell from 7695 to 5632 ms. These are two
sequential runs on one simulator. Host load and order can affect this result.
An earlier control with the original observer cancelled a press on row 22
after missing a receipt. Subscribing earlier may help. This run cannot
establish the failure rate.

After row 5, scroll down 240 pixels and up by 0.35. Each produced one drag.
At the top, allow a bounce only if the list returns to offset zero.
Check for refusal and no fixture contact on a 400 ms explicit scroll,
an out-of-bounds coordinate press at 9999 300, a press on row 999,
type without focus and alert get. Terminate the fixture and check that a scroll fails.

For each of the following runs, write the scenario name without a newline
to the fixture's Documents/scenario before launch. Use the row 24 flow.
Wait one second after open. Remove the scenario file after close.

- `landing` blocks the app for 400 ms at touch-down.
- `travel` blocks it for 400 ms during the first drag.
- `keyboard` focuses a text field. The prediction strip covered row 24
  after three passes. The fourth pass exposed it.

Both stalls produced a freeze event and two drags. All three runs selected
row 24 once. No runner was installed. The build shim saw only version
queries. The extended runs did not repeat the loaded-image audit.

## Reusing the supervisor during a search

Repeat the seven targets above on a disposable portrait iPhone 17 with iOS 27.0.
Time each `scroll --until` command separately from the next press.
Count host launches of the simulator input helper. Keep a fresh sender for
each contact. Check the selection header and the fixture contact log.

The control launched a supervisor for each contact. It used the rebased
native prototype with the updated AX owner method on main at 2315daf682.
The candidate reused an idle supervisor within a search. Both used the
same 250 ms travel. These are elapsed totals in seconds.

| Search sequence | Control | Reuse |
| --- | ---: | ---: |
| Seven targets, control first | 20.169 | 16.771 |
| Seven targets, reuse first | 20.218 | 17.095 |
| Down to 92, then up to 3, reuse first | 23.954 | 17.667 |

Each seven-target run took 16 passes and selected all seven rows.
Including seven presses and two standalone drags, helper launches fell
from 25 to 15. The long searches took ten passes each and selected both
rows. Including presses, launches fell from 22 to 4.

The candidate also passed the keyboard and both stall scenarios above.
During a separate row 92 search, interrupt the CLI at the second touch-down.
The fixture recorded down, up, down, cancel and no further touch for three
seconds. A new search and press selected row 1.

No runner was installed. The build shim saw only version queries.
These timings exclude press and do not repeat the loaded-image audit.
They cover one UIKit fixture on one host. Neither stock nor Oskar's driver
ran in this comparison.

## Reusing the sender during a search

The control at `188fbefd78` kept the supervisor but spawned one sender per drag.
The new helper also keeps the sender until the search ends or the helper
expires. Only a confirmed lift and joined monitor threads allow the sender
to accept a new plan. Each pass still reads the display and foreground app
and checks its own down and lift receipts. Presses remain separate.

Use one disposable portrait iPhone 17 on iOS 27.0. Let e2e at `7c5e40ba`
boot it with `nativeDriver().bootDevice` before opening the fixture.
On an earlier boot the driver refused to open because dtuhidd was active.
Start each sequence from a fresh app launch. Use the targets above and
check every selection against the app log. For e2e use the mobile engine
with `screen.scrollUntilVisible(screen.getByTestId(id), { direction })`
and then `screen.getByTestId(id).tap()`. For agent-device use the checkout
CLI with a warm daemon and native-only mode. Time search and press separately.
Exclude app launch, verification and the wait for the fixture log.

Elapsed seconds for search alone / search plus press, summed over targets.

| Targets | Previous | Reuse | e2e |
| --- | ---: | ---: | ---: |
| 4, 24, 48, 22, 1, 33, 5 | 16.847 / 27.177 | 13.972 / 24.311 | 15.435 / 17.031 |
| 92, 3 | 17.949 / 21.050 | 12.558 / 15.809 | 16.691 / 17.301 |
| 92, 3 in the same directions, reversed tool order | 17.672 / 20.745 | 12.476 / 15.635 | 16.447 / 17.153 |

All three selected the intended row every time. Both agent-device builds
used 16 drags for the short sequence and 20 per long sequence. The e2e
engine used 19 and 26 respectively. These are task times on one UIKit
fixture. The CLI includes client startup and the in-process engine does
not. The result cannot isolate driver speed. Exclude the overloaded
control before reboot. In an initial candidate run, the final standalone
bounce logged its lift after the CLI returned. Wait 100 ms outside the
timer before reading the log for both CLI builds.

The new helper also selected row 24 with the keyboard visible and in both
400 ms stall scenarios. Interrupting the second drag produced down, up,
down, cancel with no further input for three seconds. A new search and
press selected row 1. No runner was installed at the end. This comparison
did not repeat the loaded-image audit.

## Keeping the sender for the next press

Compare the checkout CLI at `c19d095956` with runtime reuse and the same
e2e engine at `7c5e40ba`. Use the fixture and timing boundaries above.
The runtime can park one confirmed sender for 2.5 seconds between commands.
A new device, app PID or helper binary requires a new process. Every tap
still needs its own receiver probe, second hit test and delivery receipts.

For direct taps, select rows 4, 7, 3, 6, 2, 5, 8 and 4 without scrolling.
For e2e, call the locator tap without scrollUntilVisible. Include the
first press. In the repeated run the median was 1,404 ms before reuse,
450 ms with reuse and 105 ms for e2e. The first run measured 1,672,
383 and 97 ms respectively, with host load rising during the control.
The first press with reuse in the repeat took 1,854 ms. Idle reuse does
not remove the initial launch.

For each seven-target sequence above, exclude the first, already visible
row when calculating the post-scroll press median. Across 18 presses
in three complete sequences per build, the medians were 1,614 ms before
reuse, 958 ms with reuse and 261 ms for e2e. The post-gesture stability
checks remain enabled. The CLI includes client startup, unlike e2e.

Total search and press times in seconds, including the first target:

| Sequence | Previous | Reuse | e2e |
| --- | ---: | ---: | ---: |
| Seven targets, first | 30.471 | 17.486 | 16.600 |
| Seven targets, reversed order | 26.616 | 23.050 | 20.220 |
| Seven targets, repeat | 24.144 | 17.444 | 19.032 |
| Rows 92 and 3 | 16.874 | 15.143 | 17.054 |
| Rows 92 and 3, reversed order | 16.127 | 13.827 | 17.195 |

All completed sequences selected the requested rows. One additional
control stopped at row 1 with target_receiver_unconfirmed and sent no tap.
Use the replacement run for the last complete control. Host load varied.
The reversed seven-target run includes a 4,606 ms row 5 press during
a load spike. Do not infer a general speed ranking from one UIKit screen.
The keyboard and both 400 ms stall scenarios selected row 24. Interrupting
the second drag cancelled it and the subsequent row 1 press worked.
No runner was installed at teardown. The loaded-image audit was not repeated.

## Focused text entry on iOS 27.0

Install the fixture as above. Before each launch, write one scenario name
without a newline to `Documents/scenario` in the fixture data container.
Use a fresh state directory per launch. For `type-tap`, focus the field
with `flow press id=field` after the snapshot. For `type`, `type-seeded`
and `type-selected`, the fixture sets focus at launch.

```bash
flow open dev.agentdevice.flowfixture27
flow snapshot
# For type-tap only, run: flow press id=field
flow type 'Café'
flow type ' 日本語'
flow type '👋🏽'
flow type '123'
flow scroll down --until id=row-24
flow press id=row-24
flow snapshot
flow close
```

Check for four `edited` events in the new launch's trace. Each event
must contain the cumulative text. Only `type-seeded` retains a prefix
(`Seed`). In `type-selected`, the first edit must replace `Replace`.
Check that the only selected row is 24. A nonzero `--delay-ms` must fail
without a new edit.

For the negative cases, run only `flow type abc` between the initial
snapshot and close. Expect no edits in `plain` (no focus) or `type-secure`.
Expect one edit and `edit-unconfirmed` in `type-filter` (ABC) and
`type-blur` (abc). Check that neither command resends the text.

On a disposable iPhone 17 with iOS 27.0, all eight scenarios passed.
The four successful flows each made four edits and selected row 24.
The first type command took 435–969 ms. The next three per flow took
244–367 ms (median 272 ms across 12 CLI calls). This sample includes
client startup and excludes the separate loaded-image audit. The audit
of `type-tap` showed one snapshot bridge and two input processes across
the field press, typing, four scroll passes and the final row press.
None loaded XCT or XCUI images. The fixture loaded XCTTargetBootstrap.

## Horizontal scrolls on iOS 27.0

Write `rail` or `rail-keyboard` to the fixture's `Documents/scenario`
before launching it. Run `flow snapshot`. Check the keyboard state.
Run `flow scroll right` and `flow scroll left` three times each in
alternating order. For each command, check that the trace records one
touch pair and one `endDrag` on the rail. The horizontal offset must
increase on right and decrease on left. Check for no deceleration
and no row selection.

On a disposable iPhone 17, all 12 drags passed. With the keyboard
visible, the snapshot placed the keys at y=590 and the swipe ran
at y=289. Each group ended within one point of its initial offset
of 1,000. The separate vertical run selected rows 4, 24, 48, 22, 1,
33 and 5 in order. Host load rose during that run. Use the results
for correctness only.

## Replace and clear text

Before each launch, write the scenario name to `Documents/scenario`.
Use `type`, `type-seeded`, `type-selected` or `type-tap` for plain fields.
After `flow open dev.agentdevice.flowfixture27` and `flow snapshot`, run:

```bash
printf %s 'Café 日本語👋🏽' | flow fill id=field --text-stdin
printf %s 'Value456' | flow fill id=field --text-stdin
flow fill id=field ""
flow close
```

Check one `edited` event per command with the exact replacement value.
Only the unfocused field needs a tap.

For `type-secure`, `type-secure-seeded` and `type-secure-tap`, use the
same steps with the two fixture strings `Sample7!` and `Next1234`.
Check that the final events have `first`, `second` and `empty` set in order.
The fixture compares the input in memory and logs no secure text.
Expect eight edits per password. UIKit can also report an initial
clear when the field starts with a value. Check that the CLI redacts
the stdin values. An emoji must fail before focus or editing.

For `type-secure-blur`, the field resigns focus on its first edit.
Check for one edit and an `edit-unconfirmed` error.

On a disposable iPhone 17 with iOS 27.0, all seven replacement scenarios
and the secure focus-loss case passed. The fixture confirmed both
eight-character passwords in order, including replacement at the same
length. The secure focus-loss run stopped after one edit. The stdin
test strings were absent from the daemon state in the inspected runs.
The secure tap audit showed no XCT or XCUI image in the bridge or either
input process. The fixture loaded XCTTargetBootstrap. The plain typing
regression flow found row 24 in four passes and selected it.

## Long press

Write `hold` to `Documents/scenario` before launch. Open the fixture and take a snapshot.
Check that `flow longpress 100 325 700` refuses without a touch.
Run `flow longpress id=row-4` and `flow longpress id=row-6 650`.
Run `flow scroll down --until id=row-24`, then `flow longpress id=row-24 950`.
For each hold, check for one touch pair, one `held` event on the specified row
and no selection. Compare the touch timestamps with 800, 650 and 950 ms.
Check that `flow press id=row-24` still selects the row.

Two runs on a disposable iPhone 17 with iOS 27.0 recognized all six
holds. Every duration was within 3 ms of the request. No hold selected
a row. Each coordinate command sent no touch. The final tap selected
row 24 in both runs. The bridge and both input processes loaded no
XCT or XCUI images. The fixture loaded XCTTargetBootstrap.

For the placeholder regression, use `type-placeholder` and
`type-secure-placeholder`. The caret starts at zero and the visible
value matches the placeholder. Run `flow fill id=field ""` and check for
an edit that clears the field. Both cases passed on the same simulator.

## iOS 26.2 comparison with experimental touch delivery

Use a disposable iPhone 17 with the flow fixture.
The unmodified helper at `cbb0897055` refused with `sender-not-ready`.
The measurements below used a separate patch for display discovery and
lift-only delivery observation. The patched helper initially found no
touchscreen. It worked after the first run of e2e at `7c5e40ba`.
This sample cannot establish independent cold-start reliability.

Each cell gives p50 / p95 in milliseconds. Use a fresh CLI process for
each command with a persistent daemon. Run the SDK and e2e in process.
Verify the selection in the app after the timed operation.

| Operation | Trials per path | CLI | SDK | e2e |
| --- | ---: | ---: | ---: | ---: |
| Visible press | 16 | 269 / 818 | 200 / 722 | 129 / 226 |
| Short scroll | 14 | 1764 / 1802 | 1654 / 1748 | 2324 / 2918 |
| Short scroll and press | 14 | 2593 / 2651 | 2115 / 2213 | 2739 / 3217 |
| Far scroll and press | 4 | 6740 / 7032 | 6395 / 6829 | 8332 / 8984 |

The short scroll is part of the short scroll and press trial. Each path
selected all 34 expected rows across two passes. The four far trials
give little information about tail latency.

For Return, use the `type` and `type-secure` scenarios. Fill `id=field`
with the synthetic value `Sample7!`. Read keyboard status and send
`keyboard enter`. Check for one `return` event with `matched` true and
the expected secure flag. The fixture resigns focus. Send Return again
and check that the command refuses without another event.
Both scenarios passed once on this simulator.

### Independent startup on iOS 26.2

The boot touchscreen reported CoreDevice transport and Built-In = 1.
It had no displayUUID or DisplayIntegrated value. The initial benchmark
patch rejected that combination. The corrected helper accepts it on
iOS 26.2 when the only built-in display has no UUID. If the display has
a UUID, the touchscreen must name it. The legacy observer can verify
only the process that received a lift. It cannot detect a lost touch-down
during the gesture or correlate the two events by identifier.

On a second Mac, the first disposable iPhone 17 failed before the fix,
passed with it, failed after a revert and passed after reapplication.
On a second new iPhone 17 the fixed helper was the first input client.
Both selected rows 4, 7, 3, 6, 2, 5, 8 and 4 in order. Six negative
controls produced no touches or selections. The tested patch against
`cbb0897055` had SHA-256
`a5006ebfd52f2c145f8e4f31040587d79a5cd617fa5989502852e7fa0b54e06f`.
Host load precluded timing these cold-start checks.

In the earlier comparison, excluding the first press of each pass left
14 paired warm presses. Median / p95 times in milliseconds were 264 / 278
for the CLI, 199 / 208 for the SDK and 128.5 / 226 for e2e.

### Fixed helper against e2e

Use the helper from `876a503349` and e2e `7c5e40ba`.
Use a fresh disposable iPhone 17 on iOS 26.2. Run the SDK first,
then e2e twice, then the SDK. Keep both engines in process.
Time each operation to its return. Check the selected row in the
fixture separately. Split the first visible tap from the warm taps.

Both engines selected all 52 expected rows. No receipt error or XCTest
runner was observed. Maximum one-minute and five-minute loads were
16.35 and 23.97. Each cell gives median / p95 in milliseconds.

| Operation | Trials per engine | SDK | e2e |
| --- | ---: | ---: | ---: |
| Warm visible press | 32 | 195 / 205 | 109 / 167 |
| Call to touch-down | 32 | 138 / 148 | 75 / 131 |
| Call to selection | 32 | 191 / 201 | 110 / 168 |
| Short scroll | 14 | 1705 / 1844 | 2461 / 3955 |
| Short scroll and press | 14 | 2149 / 2309 | 2714 / 4346 |
| Far scroll and press | 4 | 6839 / 7670 | 8665 / 8784 |

The first presses took 879 and 1018 ms for the SDK and 214 and 234 ms
for e2e. The short scroll is part of the corresponding search. The
touch-down and selection times describe the same 32 warm presses.
The e2e call returned before selection on all 32 warm presses by a
median of 1.7 ms. The SDK returned before selection once.

A separate warm SDK profile showed two snapshot response batches
totalling about 324 KB per press. The median time to contact dispatch
was 138 ms. Touch-down followed at 142 ms and completion at 199 ms.
Two process checks took about 11 ms combined. These measurements do
not isolate the cost of transferring or parsing the snapshots.

### Reuse the press capture

Use the tap selector capture to prove foreground ownership. Keep its
complete tree for one receiver probe in the same binding and app.
If the tree is unavailable or 100 ms have elapsed since the capture
returned, read the owner again. Check the live receiver at the point.
After the sender reports readiness, repeat the hit test before dispatch.

On a second Mac, the second revision of the change against `f1fd4edd0b`
used one snapshot response batch in all 17 profiled presses. The
baseline used two. Median traffic fell from 324,132 to 162,800 bytes.
The final revision `e8042aa7ca` combined the pending capture and
pending receiver into one state after this measurement. All 31 focused
tests and the scoped type check passed on that revision.

For 32 warm visible presses per SDK build, each cell gives median / p95
in milliseconds on the same host.

| Interval | Baseline | Second revision |
| --- | ---: | ---: |
| Call to touch-down | 159.1 / 167.7 | 112.7 / 120.1 |
| Call to selection | 211.4 / 219.0 | 164.6 / 171.8 |
| Call to return | 214.9 / 225.9 | 169.0 / 180.0 |

First presses took 717.8 and 751.8 ms before the change and 629.6
and 618.6 ms after it. All 34 baseline and 52 candidate actions
selected the expected row. There were no receipt errors. The candidate
took 2144.5 / 2241.4 ms for 14 short searches with a press and
6521.7 / 6982.8 ms for four far searches with a press.
The maximum one-minute and five-minute loads were 18.97 and 23.98.
The e2e driver at `7c5e40ba` refused input because dtuhidd was active
on both attempts. This run measures the SDK change only.

For the repeat with the final SDK build, start e2e first on a new
iPhone 17 with iOS 26.2. The simulator reported dtuhidd active three
seconds after boot, before either engine ran. The first e2e open
refused. After a restart, open succeeded. Two separate presses on row 4
returned success. The fixture recorded no touch and no selection for
either press. Exclude both from latency statistics.

At `7c5e40ba`, the e2e simulator input check in `ios_sim/session.rs`
uses screen frame changes after a drag and volume key events. A passed
check cannot confirm delivery to the fixture. Verify both the touch
events and the selected row before counting a press.

The final control used Xcode 26.2 (17C52), CoreSimulator 1174.9.2
and iOS 26.2 (23C54) on another disposable iPhone 17. The e2e driver
reported active dtuhidd and refused to open before and after a restart.
On the same simulator, the SDK at `e8042aa7ca` selected row 4. The app
recorded touch phases 0 and 3. This verifies one press on the final
build. It supplies no paired timing and does not establish why the
earlier comparison succeeded.

### Short tap and named press ownership

The iPhone 17 comparison used iOS 26.2 on a second Mac. The SDK used
`e8042aa7ca` with the 20 ms ordinary tap and the named press ownership
change. The local commits are `1f63e6ba90` and `59367658ce`. The latter
also checks a caller-supplied PID pin. The simulator run preceded that
extra guard and used no caller-supplied pin. Fill focus taps keep 50 ms.

On the same boot, the SDK and e2e at `7c5e40ba` each selected the expected
row exactly once for all 52 actions. The e2e driver initially refused
because dtuhidd was active. Its recommended restart restored delivery.
Neither guard was bypassed. Maximum one-minute and five-minute loads
were 20.83 and 23.40. No XCTest runner was observed. On iOS 26.2 only
the lift has a process receipt. The fixture independently logged touches
and selections.

| Interval in ms | Samples per engine | SDK median / p95 | e2e median / p95 |
| --- | ---: | ---: | ---: |
| Warm visible press | 32 | 119.4 / 128.4 | 122.5 / 190.4 |
| Call to down | 32 | 93.1 / 97.7 | 88.6 / 150.6 |
| Call to selection | 32 | 114.8 / 119.7 | 124.6 / 191.5 |
| Short search and press | 14 | 2051 / 2126 | 2838 / 3261 |
| Far search and press | 4 | 6174 / 6413 | 8425 / 9044 |

First presses took 574 and 580 ms for the SDK and 118 and 120 ms for
e2e. Treat the warm median as a tie. Four far searches give little
information about the tail.

In a separate duration-only comparison, all 32 paired presses were
faster at 20 ms. The median paired saving was 27.4 ms. Median / p95
fell from 158.9 / 177.2 to 131.7 / 142.5 ms. The original owner lookup
took 9.7 ms at the median. AX describe took 51.6 ms. All 17 profiled
warm candidate presses made one describe, no foregroundOwner request
and two live hit tests.

Five independent opens with snapshot disabled followed by an immediate
press each selected once. Press time ranged from 843 to 1082 ms.
Open still read the tree internally. Press read it twice. In one trace
the first reply arrived at 58 ms and the second request started at
330 ms. Helper preparation runs alongside capture. When it outlasts
the 100 ms reuse window, the receiver must capture again. Sender startup
then cost another 381 ms. Keep both live hits and the freshness bound
when testing earlier helper preparation.

### Prepare the reader and sender during app launch

The changes in `51e77e4b76` start the snapshot reader and sender in parallel
with native iPhone app launch. Preparation sends no coordinates and reads
no tree. The first dispatch still needs a fresh receiver and a matching PID.
An open without later input can start an unused sender. The idle timeout
is 2.5 seconds.

The private export on a second Mac used the previous benchmark candidate with
both preparation patches. The separate caller-supplied PID pin guard in
`59367658ce` was outside the measured path. The two focused test files
passed 65 tests. The scoped TypeScript check and build passed.

Median times in milliseconds on a disposable iPhone 17 with iOS 26.2.
The private HOME hid simulator preferences in these runs. Do not use
the cold results below to rank the engines. See the HOME control below.
Cold means a new daemon with cached binaries. Measure from open to the
app's selection to include work that moved earlier.

| SDK interval | Prior | Both preparations |
| --- | ---: | ---: |
| Open to selection (5) | 2874 | 2022 |
| First press return | 866 | 433 |
| Warm interactive snapshot (50) | 64 | 70 |
| Warm press (32) | 128 | 121 |

Both versions started one sender and one bridge. The instrumented new
flow made four describes including a failed readiness read. The prior
flow made three. Both made two live hit tests. Of 45.5 ms in a profiled
describe, 35.4 ms went to the app AX call, 6 ms to ownership checks,
1.4 ms to traversal and 1 ms to JSON.

| Same-boot interval | SDK | e2e at `7c5e40ba` |
| --- | ---: | ---: |
| Open to selection (5) | 2029 | 1778 |
| First press return | 440 | 371 |
| Warm press (16) | 121 | 125 |
| Short search and press (6) | 2036 | 2977 |
| Far search and press (2) | 6075 | 8579 |

The SDK interactive snapshot returned 11 visible rows in 52 ms. The
e2e snapshot returned 100 rows in 58 ms (25 samples each). The output
differs, so the timings cannot rank equivalent snapshot work. Initial
foreground verification and e2e input ownership failures required restarts.
No guard changed. All timed selections matched. Load stayed below 24.
Treat the search results as directional, especially the two far searches.

### Warm process identity and cold launch controls

Use the same iPhone 17 simulator with iOS 26.2 for each pair.
Compare the combined launch preparation export with the change in
`beeb3b64e5`. The bridge compares its process start time with the value
learned for a host-verified generation. The host still discovers an
unknown target and refreshes a mismatch. A probe without guest evidence
keeps the host check.

| Warm interactive snapshot, median ms | Prior | Guest identity |
| --- | ---: | ---: |
| TapRows, 36 per build | 67.1 | 60.5 |
| Settings, 36 per build | 37.4 | 32.4 |

Raw and SDK trees matched. All 12 diagnostic captures used the guest
probe in place of ps. The first snapshot command after an external
relaunch found the replacement PID. The identity change passed 17 tests,
scoped types, lint and build. Median warm press was 116.6 ms. Short and
far search with press took 1.93 s and 5.88 s. All 46 measured selections
matched. The e2e driver refused on active dtuhidd before and after the
recommended restart. Exclude this run from comparisons with e2e.

Keep parent-to-child traversal. In 30 reads per screen on TapRows and
Settings, omission produced AXError -25212 and disabling traversal
produced malformed trees. Removing individual attributes lost facts or
failed validation.

Discard the extra launch observation at 40 ms. In six cold runs per
build, median time through selection was 2219 ms without it and 2228 ms
with it. The gap between observations fell from 169 to 61 ms, but the
second read rose from 96 to 205 ms. Both arms used an isolated HOME.

### HOME control for cold startup

Use a private daemon state directory. If HOME is isolated, expose only
the disposable device directory at its normal path in that home.
Check that the host can read both simulator preference files. Report the
first launch separately. Terminate the app and start a fresh daemon for
each repeat. Use the fixture selection event as the end of both intervals.

On a second Mac, six balanced repeats per setup used the same SDK with the
identity change and cached binaries on iPhone 17, iOS 26.2. All 12 runs
selected row 4. Values are medians in milliseconds.

| Interval | Isolated HOME | Device directory linked |
| --- | ---: | ---: |
| Daemon startup to selection | 2298.7 | 1776.1 |
| Open to selection | 2080.5 | 1556.1 |
| First press return | 439.4 | 430.4 |

Linking the directory eliminated three redundant defaults writes per
repeat. The first launch observation then succeeded in all six runs.
The 523 ms difference measures the harness effect. The SDK did not change.
The first launch with preferences visible took 2984 ms including daemon
startup and 2753 ms from open. It wrote two keyboard introduction keys.
The e2e driver refused input ownership before and after restart because
dtuhidd was active. There is no paired comparison for this setup.

### Keyboard dismissal

The change in `1b875ab549` passed 42 focused tests and scoped type
checking. On the disposable simulator, dismissal with a hidden keyboard
did nothing. The plain and secure fields kept their visible keyboard.
Both returned `keyboard_dismiss_unavailable` with `dispatched: no`.
The fixture recorded zero events. The live checks used the private
benchmark export. They did not repeat the performance measurements.

### Same-boot recheck with visible preferences

A second Mac, disposable iPhone 17, iOS 26.2. The identity SDK export and
e2e `7c5e40ba` used the same boot. The input guard passed on the first
try. Peak measured load was 23.82. All 96 selections matched. No XCTest
runner launched. Times are medians in milliseconds.

| Interval | SDK | e2e |
| --- | ---: | ---: |
| Initialization through selection (12 pairs) | 1754 | 1790 |
| Open through selection (12 pairs) | 1537 | 1674 |
| Initialization | 218 | 117 |
| First press | 425 | 345 |
| Warm tap (16 per engine) | 115 | 129 |
| Short search and tap (6 targets) | 2022 | 2616 |
| Far search and tap (2 targets) | 5851 | 8957 |

The SDK finished first in 12 of 12 pairs from open and 9 of 12 pairs
including initialization. The 36 ms difference between total medians is
small. Exclude first-ever setup. The e2e driver ran first and primed
preferences. Warm snapshots took 60 and 69 ms respectively, but exposed
11 visible rows and 100 rows. Do not rank equivalent work from these reads.

After timing, the controlled scroll change in `752b133e9c` passed 25 tests
and a separate UIKit check. Travel took 399.9 ms for a 400 ms request,
249.9 ms for default up and 1200 ms for refresh. The refresh control fired
once. The 16 ms plan lifted at 160 ms including the waits. Every list came
to rest. No row was selected during these checks.

### Daemon registration and first presses after idle

Use the same disposable iPhone 17 on iOS 26.2 for both
arms. The registration change (`526c06756f`) woke the client after
publication. Both daemons registered around 124 ms. From registration
to SDK return, the median fell from 95.7 to 1.8 ms. Initialization fell
from 217.5 to 124.2 ms. Startup through app selection fell from 1752 to
1647 ms. This change affects detached daemon startup across platforms.

With registration wake enabled in both arms, compare the press preparation
change (`f925214ff0`) in four pairs per case. Measure from press invocation
to the app selection event. Times are medians in milliseconds.

| Case | Before | After | Faster pairs |
| --- | ---: | ---: | ---: |
| Immediate after open without a snapshot | 432.8 | 433.6 | 2/4 |
| Same open, then idle for 3.3 s | 852.3 | 486.5 | 4/4 |
| Snapshot, then idle for 3.3 s | 565.6 | 469.0 | 4/4 |

The immediate press already had a sender. It still waited for two matching
screen observations with a measured gap of 213 ms. After idle, the sender
started during capture. Each expired sender had one replacement. Each
press made two live hit checks and selected one row.

In a separate check of the hold change (`956fd1ff45`), the app measured
122.9 ms and 803.5 ms for 120 and 800 ms requests. The latter triggered
the long-press recognizer. An ordinary press took 22.0 ms in contact.
Each produced one down and one up. These runs did not time e2e.

### Immediate press after open without a snapshot

Use a disposable iPhone 17 on iOS 26.2 with the same preference visibility
and experimental lift-only delivery checks as above. Compare a fresh SDK
and daemon per round with e2e at `7c5e40ba`. Open TapRows with
`snapshot: false`, then immediately press row 4. End the measurement at
the app selection event. Exclude first-ever device setup.

The candidate uses one complete launch observation as the first member
of the quiet pair. The entry expires after 500 ms. A change of process
or generation invalidates it. The second member and both receiver checks
are live. Three traces showed one describe during press instead of two,
with the 200 ms interval intact. Moving the row after launch caused
another read and selected the new location. The measured export precedes
the final restriction of the baseline flag to the stabilization loop.

Medians in milliseconds on a second Mac, 12 balanced rounds per engine.

| Stage | Prior SDK | Launch baseline | e2e |
| --- | ---: | ---: | ---: |
| Initialization | 126.9 | 125.5 | 113.1 |
| First press through selection | 431.3 | 387.2 | 385.3 |
| Initialization through selection | 1669.3 | 1614.4 | 1853.2 |

The median paired press saving was 44.4 ms against the prior SDK.
The new SDK reached selection first from initialization in all 12 rounds.
The difference for the isolated first press was small. Warm presses took
110.3 ms versus 116.3 ms for e2e (16 each). Short searches with a press
took 1991.7 versus 2804.2 ms (six each). Far searches took 5864.6 versus
8704.9 ms (two each). These samples describe this fixture only.

### Single-finger gesture checks

On a disposable iPhone 17 with iOS 26.2, record the UIKit contact
phases, coordinates and selections. A pan and a directional fling
reached their endpoints in 603.4 and 100.1 ms. Edge and multi-touch
requests produced no contact. After binding the hold-preserving
operation in `329c137a44`, a path took 1100.5 ms with a 249.1 ms pause
and a turn. A held pan moved at 402.7 ms and lifted at 1000.2 ms.
A drag held for 800.4 ms at the source and 347.4 ms at the destination.
Each produced one down and one up, with no row activation.

Both horizontal swipes on a horizontal rail scrolled without activation
(100.7 and 101.1 ms). On the vertical TapRows list, horizontal swipes
in both directions selected row 6. The app received one continuous
contact. The e2e reference refused startup with dtuhidd active during
this separate check. The cause of the activation is unresolved.

### Swipe activation and multi-touch on iOS 26.2

The follow-up on a second Mac reproduced the same-row selection with the
stock XCTest runner. In the vertical table, neither backend started the
pan recognizer during horizontal motion within row 6. Both selected it.
Crossing a row boundary started a pan and prevented selection. On the
horizontal rail both scrolled without activating a row. Do not retry
a swipe solely because the offset did not change. Check the app effect.

The stock path schedules a move at 100 ms and a lift after the plan
duration in addition to that movement. The app observed movement
throughout the full 200 ms of a default swipe. Reaching the end at
100 ms and holding until 200 ms instead sent the rail to 2598 points.
Interpolating over the full interval ended at 1936.7 points, versus
1971.7 for stock. Both went from x=341 to x=60. Native interpolation
is linear. The intermediate positions differ slightly. The e2e driver
refused input ownership after restart, so this check compares stock only.

With the native patches through `81065f5ec9`, eight multi-touch commands
delivered 22 contacts and 22 lifts. Pinch, rotate, transform and two-finger
pan triggered the expected recognizers. Two- through five-finger taps held
for 122.6–122.9 ms. Interrupting a separate pinch cancelled both fingers
at 115.1 ms. The next tap worked. A settled scroll moved 547 points
without deceleration. The private test exports used instrumented UIKit
screens. The shared fixture now provides equivalent diagnostic scenarios.

Set Documents/scenario to `swipe`, `rail` or `multi` before launch.
Use the reproduction setup above. For `multi`, try these commands.

```bash
flow gesture pinch 1.5 200 400
flow gesture rotate 45 200 400
flow gesture transform 200 400 20 30 1.2 30 500
flow gesture pan 200 420 80 -40 700 --pointer-count 2
flow gesture tap 60 400 130 400 200 400 270 400 340 400 --hold-ms 120
```

Check the phases and recognizers in Documents/trace.jsonl. On 26.2
each callback named the app PID but gave identifier zero. The helper
reports `pid-lift-count` for anonymous lifts after release. A missing
lift plus a duplicate can look like a complete count. This cannot prove
finger identity. The matching of distinct down and up identifiers on
iOS 27 has fixture coverage only for multi-touch.

## iOS 27.0 verification

Use a disposable single-panel iPhone 17 with iOS 27.0 (24A434).
Use the checkout CLI with a private state directory and native-only mode.
Use the scenarios below in the same fixture. Restart the app after each scenario change.
This run checked effects only. The first boot overloaded the host.
The initial snapshot timed out. Repeat the checks after the host recovers.

- For `multi`, run the gestures above. Repeat the tap with two, three and four fingers.
  The fixture recorded 22 starts and 22 lifts across eight gestures.
  Pinch, rotation and pan recognizers fired. No row was selected.
  Before the fix the two-finger pinch cancelled even on a quiet host.
  BackBoard reported two downs with identifier zero.
  Anonymous delivery checks the expected PID and the count in each phase.
  It cannot associate an individual lift with an individual down.
- For `rows`, run `flow scroll down --until id=row-24` and `flow press id=row-24`.
  Two passes and one tap produced one selection of row 24.
- For `type` and `type-secure`, fill `field` with the fixture value `Sample7!`.
  Check `keyboard status`, then run `keyboard dismiss` twice.
  The first dismissal hid the keyboard. The second sent nothing.
  The field kept focus. Only the subsequent explicit `keyboard enter` produced a Return.
  Both callbacks reported a matching value.
- For `alert`, run `alert get`, `alert wait 2000` and `alert accept --label Save`.
  Relaunch and run `alert dismiss`. The app recorded Save and Cancel once each.
- For `permission`, use a fresh bundle identifier and unique display name for each decision.
  Open with `--no-snapshot`. Run `alert get`, `alert wait 1500`, then `alert accept` or `alert dismiss`.
  Check `alert get` again. Both prompts disappeared. The notification callback reported
  granted for Allow and denied for Don’t Allow. Two installed apps with the same name
  gave `alert_capture_undecided` and no dispatch. SpringBoard kept the prompt after
  uninstalling the duplicate. With only one matching name left, the old prompt was
  actionable again. Do not change the installed apps while handling a prompt.

No runner appeared in the simulator app or service inventory.
The sampled bridge and input process maps had no XCT or XCUI images.
The fixture itself loaded Apple's XCTTargetBootstrap.

## Home and app switcher on iOS 27.0

Tested 8ff7cd13f5 on a disposable iPhone 17 with the checkout CLI and native-only mode.
Use the rows fixture. Run `press id=row-4`, `home`, `open <bundle>`, and `app-switcher`.
Inspect the screen after each step. The fixture showed Selected 4, Home showed the launcher,
and the switcher showed the fixture card with Selected 4. A Home press from the switcher
restored the app. No XCTest runner appeared in the service or app inventory.

Before the launch change the first open missed the AX server and a restore saw a window
that did not fill the display. After the change all three fresh installs, three relaunches
and three restores returned a snapshot. All three presses after restore selected row 4.
The new retry applies only to the smaller window during native iPhone launch.
The AX server already had a separate wait. These runs do not establish that the server
will always be available on a fresh boot.

### Web content and SpringBoard reads, iOS 27.0

A disposable portrait iPhone 17 ran the checkout CLI and a private native-only
daemon. The fixture loaded Apple's XCTTargetBootstrap. The installed apps and
launch jobs had no XCTest runner at the end of the run.

- Set `Documents/scenario` to `web` and relaunch. The initial interactive tree
  contained Local page, Web choice and Details. Scroll down and take another
  interactive snapshot. Bottom was at y=715. Scroll up. Web choice returned to
  y=198. Live AX hits confirmed both frames. A new WebContent process returned
  AX error -25215 during startup. Four consecutive relaunches included the page
  in the initial snapshot after bounded reacquisition was added.
- Use `web-pair` for two independent pages. Web choice at y=198 and Second page
  at y=438 had different WebContent PIDs. Live hits matched both. A selector
  press on Web choice refused with `target_receiver_unconfirmed` before dispatch.
- Open the SpringBoard surface while the fixture is in front. Snapshot refused
  with `foreground-owner-unverified`. After Home, the interactive snapshot had
  41 nodes. After app-switcher, it had 7. A press on Settings refused with
  `springboard-surface` before dispatch. Counts depend on device state.

These checks cover local HTML and the simulator's default Home layout.
They do not cover page zoom, cross-process frames, third-party widgets,
navigation during capture, or other OS versions.

### Native WebKit button presses and keyboard geometry, iOS 27.0

This run supersedes the read-only button result above. A disposable portrait iPhone 17
used the native-only daemon. No runner was installed or running at the final check.
The app loaded XCTTargetBootstrap.

- With `web-pair`, press Second page and then Web choice by label. The app received
  two contacts. The DOM recorded one click on each button, in order, from separate pages.
- With `web-cover`, the native button covered Web choice. The press returned
  `target_not_hittable` before dispatch. The app recorded zero touches and zero clicks.
- With `web`, scroll down and press Bottom. The DOM recorded one click.
- With `keyboard`, the prediction strip began at y=546 and the keys began at y=590.
  The search for `id=row-8` took one pass with keyboardMinY=546. Pressing the same
  identifier selected row 8. Its label alone matched both the cell and its text.

### WebKit links and Home icons, iOS 27.0

A disposable portrait iPhone 17 ran the checkout CLI with a private native-only
daemon. These results supersede the read-only Home result above. The final job and
app lists contained no XCTest runner. The fixture reported XCTTargetBootstrap.

- With `web`, press `label=Details`. The app recorded one click and a hash change
  to `#details`. The next snapshot showed Bottom at y=715. The complete acquisition
  contained a Link and its sole child Link at the same frame and PID.
- With `web-pair`, press Second page, Web choice and Details. The DOM recorded the
  three clicks in order and one hash change. With `web-cover`, both the link and
  button refused with `target_not_hittable`. The app recorded no touches.
- Run `open --surface springboard` with the fixture still in front. Pressing its
  icon refused with `foreground-owner-unverified` and `dispatched: no`.
  Run `home` and inspect the visible icons. Pressing FlowFixture restored its PID.
  Pressing Safari in the Dock brought the MobileSafari PID to the foreground.
  The Utilities folder and a 500 ms icon hold both refused before dispatch.
- With `--settle`, opening FlowFixture returned success and `settled: false`.
  SpringBoard no longer owned the foreground. An independent AX read identified
  the fixture PID. The session stayed on SpringBoard.

The web fixture uses local HTML. It does not check remote navigation, changing
URLs, mixed-content links or DOM overlays that accessibility cannot see.

### WebKit editing on iOS 27.0

Tested the web text change on top of `810355f509` with the checkout CLI,
native-only mode and a disposable portrait iPhone 17. An unrelated runner
installation predated the first CLI launch. After rebooting the simulator
and removing that installation, the final run started and ended with no
runner installed. All 20 reported captures used the simulator AX bridge.
The fixture still reported Apple's XCTTargetBootstrap image.

Set `Documents/scenario` to `web-text` and relaunch the fixture.

- Fill `label="Full name"` with Jules. Type é, replace with Alice, then clear.
  The input events reported lengths 5, 6, 5 and 0. The snapshot showed the
  placeholder after clearing.
- Fill `label=Passcode` with seven printable ASCII characters. Verify that
  `type X` refuses. Replace with five characters and clear. The DOM reported
  lengths 1 through 7, 1 through 5, then 0. A non-ASCII fill refused.
- Fill `label=Redirect`. Its focus handler moves focus to Passcode. The tap
  was dispatched. The helper refused with `typing-unproven` and neither
  field emitted an input event.
- Dismiss the keyboard. Press Full name and type Zażółć. The DOM reported
  length 6 and the snapshot matched. Return reported dispatch only.

The trace contained exactly these 18 input events. It records lengths only.
The native `type` and `type-secure` scenarios each accepted fill, clear
and Return. Each produced one Return callback.

### Multiline WebKit and the app switcher

On a disposable iPhone 17 with iOS 27.0, use the native-only checkout CLI
and set the fixture scenario to `web-editor`. This run used the changes
on top of `164793a002`. No runner was installed before or after the run.

- Fill Notes (textarea) and Draft (contenteditable textbox) separately
  with `First\nSecond`, append `\nCafé`, then replace with `Hello\nWorld`.
  Use literal LF for each `\n`. The snapshots matched all six values.
- Clear each editor. Notes cleared. Draft retained a single LF with the
  caret at zero. The helper reported `edit-unconfirmed` and did not retry.
- Relaunch. Fill both, then switch between populated editors and replace
  both. Notes reported `Moved\nBack` and Draft reported `More\nText`.
- Use `app-switcher`, `open --surface springboard` and `snapshot --raw`.
  Press the full scene ID of the fixture card. Both trials restored the
  expected process. A 150 ms hold refused before dispatch.

An independent iOS 26.2 probe found the multiline trait on both editors.
A blank textarea point could return no hit. That probe did not exercise
the checkout CLI or prove card support on 26.2.

### Multiline editing on a SimLock slim iPhone 17, iOS 27.0

Use the lease device set for the snapshot bridge and the input sender.
In the `notes` scenario, fill `id=notes` with `First\nSecond`, then type
`\nCafé`. The raw snapshot showed all three lines. Replace the value with
`Hello\nWorld`, send Return and clear the field. The snapshots showed a
trailing newline, then no value. After keyboard dismissal, a new fill
reported `Again`. A focused text view can return no hit after Return.
An earlier fixture with a table behind it returned the underlying row
instead. Neither result authorizes a tap.

In `web-editor`, clearing Draft left a non-selectable newline. The command
reported `edit-unconfirmed`. A separate fill with `Fresh` and an append
with `Fresh` produced `FreshFresh`. In Notes, Return produced a selectable
newline. Filling with `Real` replaced it without a trailing newline.

### SwiftUI Toggle on a slim iPhone 17, iOS 27.0

After rebasing onto `62f8a82ce9`, a SwiftUI Form with a Toggle named
`Airplane mode` and identifier `flight` reported a SwiftUI row and an
unnamed UISwitch child. AXRuntime hit the named row at both (201, 123)
and (340, 123). The second probe refused the row as a cover before the fix.

The app recorded state transitions with SwiftUI onChange. The first pair
of presses by ID and label recorded only one transition. Six spaced ID
presses then alternated the value. Four relaunches with one immediate
press each switched it on. Four repeats of the original pair each logged
on then off. The first discrepancy remains unexplained. A delivery receipt
does not confirm a value change. Do not retry a delivered press.

Repeat the Form experiment without the accessibility identifier on a
slim iPhone 17 with iOS 27.0. At `1d2ce6baf7`, the label selector
refused the enclosing row as a cover. With the label-only check, the
first press switched it on. In each of five relaunches, press by label,
read a raw snapshot and press the named switch by its new reference.
The app recorded exactly one on and one off transition in each round.
These rounds do not explain the earlier missed transition with an ID.

### Dialog freshness and dispatch on iPhone 17, iOS 27.0

The final 100 ms check starts before the helper rereads the dialog. It
includes comparing the buttons, checking the hit, reading the foreground
process and arming the supervisor. In a separate build, a 150 ms delay
before the comparison produced `alert-unproven` with `delivery: none`.
The same dialog remained available. The normal helper produced one Save
callback and, after relaunch, one Cancel callback.

Under heavy boot load, a three-second wait for the notification prompt
expired. Dismiss reported no alert and sent nothing. A subsequent read
identified the system dialog. Dismiss then removed it, the next read
reported no alert and the app recorded one denial without an error.
This run checks behavior only. It does not establish a prompt latency.

If a press returns and the confirmation read fails, the read's own
no-dispatch result cannot describe the press. The shared tree driver
reports uncertain dispatch for that failure. Do not retry the press.

On the same disposable iPhone after a restart, Oskar at `7c5e40ba`
again refused to open because dtuhidd was active. No paired time is
available. With the checkout SDK and a running private daemon, the rows
fixture recorded exactly the requested selection on all 50 calls,
including warmups and a repeated block. Times measure SDK return.
Verification runs outside the timer.

- Two blocks of 17 visible presses, excluding the first of each, gave
  116 ms median and 173 ms nearest-rank p95.
- After a warmup on row 4, search and press rows 24, 48, 22, 1, 33 and 5.
  The first median was 2,009 ms. The five-minute load ended at 24.31,
  above the limit of 24. The repeat ended at 23.89 with a 1,984.5 ms median.
- From the top, search and press row 92, then row 3. Each took ten passes.
  The two calls took 6,337 ms and 5,725 ms.

### Action sheets and permission prompts on a slim iPhone 17, iOS 27.0

Use the native-only checkout CLI with a fresh session. These checks used
the change on top of `df2249bcc0`. Use a disposable device for the first
launch prompts. Do not sign in or save a contact.

- For each of `alert` and `sheet`, relaunch, run `alert wait 4000`, then
  `alert accept --label Save`. Relaunch and repeat with `alert dismiss`.
  Each run produced exactly one matching Save or Cancel callback.
  Before the change the sheet returned `none`. The UIKit alert and sheet
  shared a title and buttons. Only the alert exposed trait bit 56.
  A separate AX probe on a second Mac reproduced that distinction on iOS 26.2.
- In Calendar, press Continue on the first launch. The location prompt
  previously returned `undecided`. Read it with `alert get`, then run
  `alert dismiss`. The notification prompt appeared next. Dismiss it
  separately. Both reported Don’t Allow. The day view became readable.
- Open Maps. With the location prompt still present, open Settings and run
  `alert dismiss`. It returned `alert_capture_undecided` with no dispatch.
  Reopen Maps. Run `alert wait 4000` and `alert dismiss`. The Maps
  onboarding screen became readable. An alert dismissal there sent nothing.
- In Contacts, press Add and run `fill 'id="First name"' Example`.
  Press close. The confirmation appeared under a UIKit popover.
  `alert dismiss` returned `alert_button_undecided` without dispatch.
  The next read still showed the same confirmation. Only after checking
  that it refers to the unsaved test draft, run
  `alert accept --label "Discard Changes"`. The list returned.
- In Settings, press `id=com.apple.settings.primaryAppleAccount`. In
  Calendar, press Calendars. Neither ordinary sheet registered as an
  alert. Press Close in Settings and close in Calendar. Both returned to
  the original screen. The first cold Settings read had refused ownership.
  Once stable, Settings also supported General and About by label.
- For `share`, the AX tree contained `ShareSheet.RemoteContainerView`.
  `alert dismiss` sent nothing. Snapshot refused with
  `remote-content-boundary`. Remote share actions remain unsupported.

The final service and app inventories contained no XCTest runner.
The fixture loaded Apple's XCTTargetBootstrap. The iOS 26.2 probe did
not exercise the checkout CLI.

### Remote share sheet and cold Settings, iPhone 17, iOS 27.0

This supersedes the earlier refusal for a verified sharing service.
Use a disposable slim simulator with the native-only checkout CLI.
With the `share` scenario, relaunch the fixture and run `snapshot -i`
immediately. Run `snapshot --raw` after one second. Three consecutive
rounds showed Copy in both reads. The raw action cell started at
(28.67, 730.67) in screen points. Its local origin was (19.67, 229.67)
inside the sheet at (9, 501). The service PID differed from the app PID.
One earlier presentation had a second remote reference. Its own read
returned zero children and CGRectZero beside the live scene.

Pressing Copy, pressing row-4 behind the sheet and scrolling refused
with `remote-content-boundary` and no dispatch. The sheet stayed open.
Relaunching into `web` showed Web choice and Details. In `rows`, pressing
row-4 produced Selected 4. The final app and service inventories showed
no XCTest runner.

Before the change, opening Settings with `--no-snapshot` returned before
ownership settled. Two immediate snapshots refused. A separate relaunch
also failed its first snapshot with an unavailable AX server. After the
change, four Settings relaunches produced four immediate snapshots.
A further relaunch followed by a press on General reached About in the
settled tree. The first read during navigation still included the old
screen. Launch ownership does not imply a settled navigation animation.

The iOS 26.2 probe on a second Mac confirmed the downward path from
ShareSheet.RemoteContainerView through the hosting and presentation
views to the remote service. An upward parent walk reported a different
owner. Only the downward reference is used. The iOS 26.2 probe did not
test the integrated CLI.

### Share sheet dismissal and Copy, iPhone 17, iOS 27.0

On a disposable SimLock slim simulator, the interactive snapshot exposed
two hittable elements. The host app remained in front. A probe that expected
the host to receive Copy instead saw the service PID and cancelled.

- In the share fixture, `press 'label="Copy" hittable=true'` completed once
  with `com.apple.UIKit.activity.CopyToPasteboard` and no error. The label
  alone matched three elements. The fixture used synthetic text.
- On a fresh presentation, `press id=PopoverDismissRegion` completed once
  with an empty activity, completed=false and no error. The center was above the sheet.
- On another presentation, `scroll down` refused with `remote-content-boundary`
  before dispatch. The sheet stayed open.
- A row press selected row 4. The app alert accepted Save. The final job and
  app lists contained no runner. The app reported Apple's XCTTargetBootstrap.

A second slim simulator ran the final build. A 500 ms hold on the hittable
Copy cell refused before dispatch. Copy and dismissal then each produced
one matching callback on separate presentations.

On a second Mac, the iOS 26.2 probe found the same host dimming view and remote
Copy cell for text and URLs. The service frame offset mapped the local cell
to its screen hit. This was an AX probe only. No action was sent there.

### Share sheet Apps navigation, iPhone 17, iOS 27.0

A disposable SimLock slim simulator ran the checkout CLI against the share
fixture. More opened Apps in a second scene of the same SharingUIService.
The original sheet remained in the raw tree. Only Done was hittable. A
request for hittable Copy failed before dispatch while Apps was open.

Before the return check, Done delivered but its first settle read refused
during the transition. With the check, four successive rounds of
`press 'label="More" hittable=true' --settle` and
`press 'label="Done" hittable=true' --settle` all reported settled.
The final snapshot exposed dismissal, More and Copy. Only dismissal
produced a completion callback, with no activity and completed=false.
The final app and job lists showed no runner.

On a second Mac, an iPhone 17 running iOS 26.2 returned a SharingUIService
hit at (157, 665). The More cell had role UIShareGroupActivityCell,
identifier shareCell and local frame (106.667, 104.333, 82, 122.333).
This probe did not press More or verify the Apps panel.

### Save to Files navigation, iPhone 17, iOS 27.0

A slim simulator with the apps exception displayed the picker but returned
AX error -25215 for the extension. Hit tests inside the picker returned no
element. The full simulator exposed SaveToFiles in a second scene. Its local
origin was 62 points above the screen origin of the picker. Browse and Cancel
both received touches in the extension process. UIKit also supplied an empty
tracking window beside the live scene.

The checkout CLI completed three Save to Files → Browse → Cancel cycles with
`--settle`, including one after relaunch. The first cycle preceded the extra
native check for an existing share scene. Each picker snapshot had one
hittable control. Save stayed non-hittable. More and Done still settled after
returning. Both final dismissals reported completed=false and no activity.
The final app and job lists showed no runner. The fixture reported Apple's
XCTTargetBootstrap. The extension had already launched during probing.

On a second Mac, the slim iOS 26.2 simulator returned a Save to Files hit in the
sharing service at (157, 795), with identifier actionGroupCell and local
frame (106.67, 228.33, 82, 138.33). The probe did not open the picker.

### Standalone Files picker, iPhone 17, iOS 27.0

The `picker` scenario presents a plain-text document picker. The full SimLock
simulator reported a 402 × 874 hosting view and remote root, but an 804 × 1748
remote leaf. The service had a second empty touch fallback view. The host
also exposed a duplicate Cancel tracking view. Only the service button was
hittable.

During presentation, an initial wait failed on an incomplete remote tree.
During a tab change, Shared once failed to settle. After classifying that
native refusal as retriable for polling and verifying tab selection after
delivery, two relaunches passed `wait 'label="Cancel" hittable=true' 8000`.
Recents, Shared, Browse and Cancel settled in both runs. The fixture logged
one cancellation per run and no selection. The final app and job lists
showed no runner. The app reported Apple's XCTTargetBootstrap.

On a second Mac, a full iPhone 17 on iOS 26.2 exposed Cancel in the same service
and navigation bar. The probe only inspected the hit and its ancestors.
It did not press any controls.

## Native input and operation inventory, 2026-12-29

The iOS 27.0 runtime fixture admitted 70 of 81 stock iPhone operations and
48 of 81 iPad operations in native-only mode. These counts describe the
bindings. They do not measure feature parity. For example, keyboard presses
require a focused field and do not support modifier chords.

Later revisions added custom-action snapshots, Back and orientation changes.
The remaining iPhone operations include accessibility audits, the Action button,
lock, unlock and VoiceOver.
The direct selector tap and point-text shortcuts are also absent. Ordinary
selectors can use the snapshot route. Preparing an XCTest runner is excluded
by design. Keep native-only mode opt-in.

On a disposable SimLock slim iPhone 17 with iOS 27.0 in portrait, the checkout
CLI used its own native-only daemon. Focus sent one tap to the field and
none to the list row. Left and Delete changed abc to ac. Return fired once
in each of the plain and secure fixtures. A repeat after blur was refused.
One fill after a secure-to-plain transition returned remote-content-boundary
with unknown dispatch. The fixture recorded no edit. A fresh launch worked.

Multiline Unicode text survived writer exit. An empty write cleared the text.
A truncated input left the previous value intact. The writer's loader trace
and the running bridge's image map contained no XCT or XCUI images. No runner
was installed or running. The app itself loaded Apple's XCTTargetBootstrap,
so this evidence is limited to the inspected automation processes.

## Back and action names, 2026-12-30

Set the fixture's Documents/scenario to `navigation` before launch. The
Details screen has a UIKit system back button and a Message label with two
custom actions. The Inbox root has neither.

On a disposable SimLock slim iPhone 17 with iOS 27.0, the native-only checkout
CLI returned Reply and Archive with `snapshot -i --actions`. A plain snapshot
omitted them. After `back --in-app`, `snapshot --actions` showed Inbox with
no actions. Another `back` returned `back_swipe_not_dispatched`. The app
recorded one down and one lift at (38, 84) and no action invocation.
No XCTest runner appeared in the installed apps or job list. The fixture
itself loaded Apple's XCTTargetBootstrap.

The first implementation reported an unverified outcome after a successful
pop. The revised check allows transient ambiguous bars between observations,
but only two stable reads of the destination confirm a pop. Six pops passed
across the initial and reusable fixtures, including four with `--system`.
This does not test custom navigation bars, edge swipes or iPad interaction.

### Display orientation before contact

For a single selector tap in a full-screen landscape app, the bridge converts the
app point to panel coordinates for the hit test. Both live hits must agree on the
receiver, orientation, viewport and panel point. The sender refreshes CADisplay
before contact, including when a parked process handles the next tap. A stale orientation prevents dispatch.

On a disposable SimLock slim iPhone 17 with iOS 27.0, the fixture requested
rotation through UIWindowScene. The native CLI selected rows 4 and 2 at rot90,
4 and 3 at rot270 and 4 and 1 in portrait. Each tap produced one down, one lift
and one selection. A rot270 plan at rot90 returned `orientation-unverified` with
`delivery: none`. Raw point presses in both landscape directions sent no touch.

### Native orientation and motion

On an iPhone 17 the foldable picker changed CoreMotion while the display stayed
in portrait. The single-panel helper sends a device orientation event to the
simulator workspace instead. A separate display read verifies the result.

On a disposable slim iPhone 17 with iOS 27.0, the checkout CLI ran
`orientation portrait`, `orientation landscape-left`, `orientation landscape-right`
and `orientation portrait` in order. The lit display reported rot0, rot270,
rot90 and rot0. Both landscape snapshots measured 874 × 402. Both portrait
snapshots measured 402 × 874. A down scroll and an up scroll succeeded at each
step. Settings stayed in portrait and returned `orientation-unverified`.

In each orientation the app recorded two fingers for
`gesture pan 230 260 -100 -120 500 --pointer-count 2`. Each finger moved by
the requested delta. Changing orientation during a separate three-second pan
produced a cancellation in the app and `dispatched: unknown` in the CLI.
During earlier transitions, captures refused while the app window did not
fill the display.

A standalone guest probe on iOS 26.2 confirmed both landscape directions and
portrait on a slim iPhone 17 with a rotating UIKit app and Safari. It did not
exercise the integrated CLI there.

### Landscape holds and native fields

On a disposable SimLock slim iPhone 17 with iOS 27.0, landscape-left
`longpress id=row-4 800` and `press id=row-3 --hold-ms 800` each fired
the requested row's hold recognizer once. Each contact lasted about 801 ms
and produced one down and one lift without a selection.

In landscape-left, `fill` followed by `type` changed the fixture's plain
field from Hello to HelloABC. In landscape-right, the secure field accepted
`fill`, refused an additional `type` with no dispatch, and confirmed the
expected value on Return. The fixture logged redacted edits for the password.
The focus tap uses the same two live panel checks as a press. Text and key
events still require the sender to verify the focused field. At this revision, WebKit input
and automatic dismissal of a visible keyboard still required portrait.

On a second slim iPhone 17 in landscape-right, `focus 58 85` followed by
`type Focused` produced one contact and one edit. Keyboard status reported
visible. Dismissal returned `keyboard_dismiss_unavailable` without dispatch.

### Landscape verification, 2026-12-31

The native-only checkout CLI used two disposable SimLock slim iPhone 17
simulators on iOS 27.0 with WebKit services enabled.

- In each landscape direction the page logged one click each on Web choice,
  Confirmed, Details and Bottom. Details navigated to the fragment at the
  bottom of the page. Back in the separate UIKit navigation fixture returned
  from Details to Inbox. The app alert recorded Cancel.
- In both directions a labelled WebKit field recorded lengths 3 and 6 after
  fill and type. The password input recorded lengths 1 through 8. This checks
  the event sequence and length only.
- Landscape-left dismissal hid the visible keyboard for a plain native field.
  Landscape-right dismissal hid it for a secure native field on a fresh phone.
  The next request reported that the keyboard was already hidden.

### Remaining parity work

1. Test the same cases across supported iOS runtimes, including the 26.2
   lift-only observer. Check rotation during contact, keyboard transitions
   and view replacement. Never repeat an action after uncertain delivery.
2. Verify system ownership separately for permission prompts, remote sheets,
   the Action button, screen lock and unlock. Check the resulting state for
   each operation. Verify VoiceOver state restoration and audit result parity.
3. Cover keyboard modifiers, jitter and double-tap.
   Preserve focus and receiver checks for every event.
4. Verify iPad window ownership and upside-down mapping. Verify the active
   panel and touchscreen on multi-panel devices before enabling their input.
5. Compare end-to-end cold and warm runs with the stock runner on real apps.
   Keep the mode opt-in while the operation matrix has gaps.

### Delayed text input, 2026-12-31

The native-only checkout CLI used a disposable SimLock slim iPhone 17
on iOS 27.0 with WebKit services enabled.

- A 90 ms fill produced three edits for `A👋🏽龍`. The app measured 117 and
  129 ms between edits. A 75 ms append produced three edits 100 and 99 ms
  apart. The delay starts after confirmation. Clearing left the field empty.
- A secure fill produced eight redacted edits. Return confirmed the fixture
  value. Replacing selected plain text produced the expected four prefixes.
- The fixture moved focus 150 ms after the first character during a 600 ms
  delay. Only the first character arrived. Focus loss and an uppercase filter
  also stopped delivery after one edit. All three returned `edit-unconfirmed`.
- A native text view preserved a line break. A single-line web field accepted
  text with a space. The textarea and contenteditable probes stopped after
  partial edits. The final implementation rejected both delayed fills before
  a touch. Both zero-delay replacements succeeded.
- A three-character fill at 10,000 ms was refused before focus. Admission
  estimates 50 ms per character plus requested pauses against 16 seconds.
  This estimate is not a completion deadline. A selected value identical
  to the first character can prevent proof of the first edit.

### Coordinate taps, 2026-12-31

On a disposable SimLock slim iPhone 17 with iOS 27.0, the native-only CLI
selected row 4 with `tap 201 338` in portrait. The selector control
`press id=row-5` selected row 5. In both landscape orientations,
`tap 400 148` selected row 2. Each selection produced one down and one lift.
At portrait width 402, x=402 was refused. A 150 ms hold and a count of
two were also refused. None of the three refusals produced a touch.

Explicit coordinates start with a fresh receiver check at dispatch. A selector
or ref with missing evidence cannot take this path. The app must own the
named receiver. A second hit must match before contact. These checks do
not establish which control the user intended or prove activation.

### Repeated taps and coordinate holds, 2026-12-31

On a disposable slim iPhone 17 with iOS 27.0, an 800 ms coordinate hold
activated the recognizer on row 4 once. Three coordinate taps selected row 4
three times. Three selector taps selected row 5 three times. Two landscape
coordinate taps selected row 2 twice. The interval precedes the fresh capture
and receiver checks, so it is a minimum delay.

In Settings, repeating the General tap stopped after the first navigation.
The next receiver differed. The error reported one dispatched step and
unknown delivery. Do not retry the whole sequence.
