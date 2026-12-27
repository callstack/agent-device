# Author iOS smoke scenarios

Use this for `test/integration/ios-simulator-e2e/` and its native input regressions.
Use [device verification](../../../docs/agents/device-verification.md) for builds and cleanup.

## Declare the starting state

Register the scenario in `scenarios.ts` and bind its implementation in `live-runner.ts`.
Declare `setup` on every smoke scenario:

- `fixture-home`: the runner opens a fresh session, relaunches the fixture, and observes the home title and visible Form tab.
- `scenario-owned`: the scenario opens its own app or launch URL and observes its own first landmark.
- `no-session`: the scenario tests inventory or installation without opening an app.

For a form interaction scenario, use the existing registration pattern:

```ts
{ id: 'smoke:form-input', runner: 'formInput', tier: 'smoke', setup: 'fixture-home' }
```

Run commands serially on the selected device.
The runner closes the preceding session and assigns a distinct session to each smoke scenario.
Session recreation clears stored launch URLs; relaunch alone retains them.
Keep assertions inside the scenario's Node subtest.
Keep command and behavior coverage in their existing coverage registries.
The full tier remains a sequential journey with scenario-owned transitions; smoke setup metadata does not apply to it.

## Observe the behavior under test

Navigate through stable fixture controls when navigation is setup for another feature.
Keep URL delivery in the dedicated deep-link scenario.
Assert the route, event payload, clear-state data canary, and onward navigation there.
Observe its destination before checking for a system confirmation.
If the result carries `APP_NOT_RUNNING`, use `waitForDeepLinkDestination` to handle the exact fixture confirmation.
A typed absent alert needs no action; an unexpected prompt or alert failure fails the scenario.
Automatic confirmation remains covered by the launch-confirmation and lifecycle tests.

Use semantic readiness landmarks before interaction.
A title alone can precede the React tab controls.
Before testing keyboard dismissal, require the fixture's visible Done return key. `keyboard dismiss` refuses it, and `keyboard enter` submits.
Enable the simulator software keyboard for that lifecycle contract.
For intentionally truncated raw-depth assertions, validate the structural frontier; require semantic capture quality on regular and full-raw observations.
Use the built CLI for preparation and execution after building once.
Source and built clients have different daemon code signatures; alternating them can replace the daemon under test.
Use the built SDK with the existing-daemon transport for forced-backend probes.
Do not let a probe start or replace the daemon under test.

## Keep recovery bounded

Use `runStep` for the shared single-repeat observation policy.
Require both a retriable verdict and a typed prevented-observation reason.
Fail readable absence, exhausted readable waits, invalid selectors, and incorrect values.
If a helper owns retries, pass `reattemptInfrastructureMiss: undefined` on every attempt.
Keep cleanup retries in `retryCleanupStep`; return failed results with `allowFailure: true` so its typed already-clean handling applies on every attempt.
Capture exhausted cleanup failures through the shared harness before continuing cleanup.
Report them separately from scenario assertions.
Replay-suite attempt policies have their own owner; this step policy does not redefine them.

## Match input assertions to the contract

For masked unverified input, poll the app-owned delivery canary and assert zero password-toggle presses.
Require the canary to acknowledge the entire requested suffix.
Do not infer replacement or length from masking bullets.
For readable input, retain exact replacement assertions and deliberately dropped-select-all regressions.
Keep unreadable classification and bounded clearing in their owning policy tests.

## Verify simulator smoke changes

Read the live entry point's environment contract before running it.
Build a current Release fixture with embedded JavaScript for simulator smoke verification.
If a headless simulator minimizes its software keyboard, inspect its runtime setting:

```sh
xcrun simctl spawn <udid> defaults read com.apple.keyboard.preferences AutomaticMinimizationEnabled
xcrun simctl spawn <udid> defaults write com.apple.keyboard.preferences AutomaticMinimizationEnabled -bool false
```

The iOS workflow sets this before fixture smoke.
For local verification, record the prior value and restore it afterward.
Run the changed scenario through the checked-in smoke entry point and preserve its coverage and failure artifacts.
Record the source SHA, device, command, and semantic result under [device verification](../../../docs/agents/device-verification.md).
For regressions, prove the test fails without the fix using [isolated experiments](../../../docs/agents/test-experiments.md).
Do not count skipped device tests as passed.

## Compare Apple smoke jobs

To compare simulator counts on one revision, run the Replay Manual workflow.

```sh
gh workflow run replays-manual.yml --ref <branch> -f compare-ios-smoke=true
```

This dispatch starts three paid Mac jobs.
Each job runs Apple smoke with one full simulator.
The serial job uses that simulator for all tests.
The other jobs lease two or four local slim simulators while the full simulator runs XCTest, preflight, log checks and replays.
Only the fixture smoke scenarios run in parallel.
The full simulator retains inventory, installation and screen recording.
Each slim simulator gets a copy of the prebuilt runner and the same fixture.
The manual full tier stays sequential.

Read the Smoke Tests summary for job seconds and estimated Mac costs.
The summary prints the [benchmark rate](https://github.com/callstackincubator/ios-ci-benchmark/blob/main/FIXED.md) used for both estimates.
The [first comparison](https://github.com/callstack/agent-device/actions/runs/50001400006) took 268, 314 and 378 seconds with zero, two and four additional simulators.
When provisioning overlapped the full-simulator checks, the [second comparison](https://github.com/callstack/agent-device/actions/runs/50002848295) took 284, 350 and 365 seconds respectively.
All six jobs passed. Keep the serial default for this workload unless new measurements show an improvement.
Compare jobs with the same SHA, runtime, runner cache result and fixture source.
Check each job conclusion before you compare speed.
In each Apple artifact, read the coverage reports under `test/artifacts/ios-simulator`.
For a parallel run, check the aggregate report for complete coverage.
Use each worker report to compare `startedAtMs` and `endedAtMs` for the worker and its scenarios.
If the latest scenario start precedes the earliest end across the selected scenarios, their execution overlapped.
Use `ios-fixture-e2e-host-pressure.log` to check host load and memory during the fixture E2E tests.
Sampling starts after simulator preparation and ends when the fixture test command exits.
Use Actions step durations for setup and earlier smoke work.
For the grant times, read `ios-slim.json`.
