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

## Limits

On the first activation during development the initial interactive capture warned
that the app server was unavailable. The next explicit snapshot succeeded.
The press path requires a named receiver and can refuse complex or ambiguous hierarchies.
Accessibility cannot prove that a transparent or inaccessible overlay passes a touch.
This experiment requires down and up delivery receipts. The iOS 26.2 probe found
only a lift receipt there, so the weaker path is excluded. No performance comparison
or typing, alert, web, rotation, or tablet support is claimed.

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
a left scroll, a coordinate press at 200 300, a press on row 999,
type and alert get. Terminate the fixture and check that a scroll fails.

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
