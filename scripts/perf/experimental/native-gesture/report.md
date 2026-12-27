# Native contact without XCTest: interim notes

Date: 2026-12-27. Paused for host load, before any benchmark. Base: `067e6f568b`. Device: iPhone Air simulator, iOS 27.0, Xcode 27.1.

**All timings of this session are invalid.** The 1-minute load average was between 167 and 998. No arm was compared with another.

## What the app's own callbacks showed

These runs used the build before the delivery receipts and the guard process. No XCTest runner ran.

- A tap at (210, 480) gave `touch:down`, `touch:up` and opened row 108, the row under it. Seen in 3 of 3 taps.
- A settled scroll from 730 to 136 with a 250 ms travel ended in `touch:up` and moved the list by 573 pt. Seen in 2 of 2.
- With a 400 ms stall 150 ms after the touch-down, the list moved by 576 pt, but the contact ended in `touch:cancel`, in 2 of 2.
  The old echo guard gave it up by mistake. **A settled lift under a stall is not proven.**
- Closing stdin during a drag gave `touch:cancel`, 1 of 1. SIGTERM was only seen before the touch-down, where nothing was sent.
- A plan outside the screen was refused and nothing was sent.
- The helper reported all these good contacts as `input-lost`, because its echo check could not work.

## Findings

- Guest HID dispatch from a `simctl spawn` process works while `com.apple.coredevice.dtuhidd.active` is 1. The e2e driver at `7c5e40bae292`
  documents that input through the legacy host port can then be dropped without an error.
- **SIGKILL of `simctl` left a finger down.** The helper died with it. A later event ended the touch. The guard process is meant to fix this. It is untested.
- No HID event system client type (0 to 4) saw the dispatched touches.
- `BKSTouchDeliveryObservationService` reports each delivery and lift. It needs the simulated entitlement
  `com.apple.backboardd.touchDeliveryObservation`, which only this helper declares. A probe saw it work for 2 of 2 taps. The helper's use of it is untested.
- A touch sent through the touchscreen of another display disturbed the next tap. The helper picks the main display.
- The addon in `/private/tmp/perf-4274-apple.8vVbCW` is not `7c5e40ba`: it was built before that commit and its sources differ. A new one was built
  from a clean clone of the commit, with rustc 1.101.0 instead of the pinned 1.100.0, and its TypeScript without type checking. It booted the simulator. It has sent no gesture here.

## Side effect

An `open` and `snapshot` batch fell back to XCTest at 07:53:40. The T3 daemon then replaced the installed
`com.callstack.agentdevice.runner.uitests.xctrunner` on this simulator. The previous copy is not recoverable.
Launch the fixture only with a batch of `open` and `apps`. An `open` alone also prepares the runner.

## Not done

1. Run the build with the receipts and the guard, then repeat SIGKILL, a hung helper, SIGTERM during the contact, and a change of the app in front.
2. Show that attribute 5004 is answered on the app's main thread, and test the 24 ms cap for a prompt answer.
3. The adapter `sendSimulatorContact`, its build cache entry, the package file list, and tests of `Contact.h`.
4. The comparison with the e2e addon: 200 and 250 ms, random freezes at the start, middle and end, busy, refresh, drag, taps, search.
5. Find why each trial took about 7 s in the harness.
