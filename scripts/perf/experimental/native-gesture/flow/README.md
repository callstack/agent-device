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
