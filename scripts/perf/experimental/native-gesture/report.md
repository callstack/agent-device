# Archived contact probe

For the integrated CLI, see [the current flow and measurements](flow/README.md). The notes below describe only the initial prototype.

Date: 2026-12-27. Base: `067e6f568b`. Device: iPhone Air simulator, iOS 27.0, Xcode 27.1. Device work is paused for host load.

**The initial source has not run in a simulator, and its last change has not been compiled.** See [Offline checks](#offline-checks).
Every observation of an app below is from older builds. **All timings are invalid**: the 1-minute load average was between 167 and 998.
Nothing was compared with the e2e addon.

## Offline checks

At `f9385256df`, on macOS, with one worker:

- 42 of 42 tests in the two `simulator-input` files passed. They compile the helper for the simulator with every warning as an error.
- A typecheck of the adapter, its tests and the harness found nothing. The formatter ran. The linter found two style errors, which are fixed.
- 5 repeats of 6 supervisor cases gave one cancel after the sender's death for each sender that died, hung or was suspended, and no move after it.
  A refusal gave no cancel. A process that is not a child was not signalled.
- **One case failed at times although the suite passed:** the sender did not hear a stop, in 1 of 5, 1 of 60 and 2 of 89 runs. The supervisor's deadline then killed it
  and sent the cancel, so it was safe but late. In both runs that were examined, the sender slept in `read` after a `shutdown` of the link had succeeded at about the time of
  the sender's own write. A smaller program did not show it in 11,400 runs, so the cause is not proven.

The fix came after that and **has not been compiled or run**, because the 5-minute load passed 24: the supervisor sends a stop byte in place of the shutdown,
and the sender wakes every 50 ms and also checks that its supervisor lives. Repeat the `stops` case at least 300 times.

Broken copies of the supervisor were made to show that the tests can fail. That run was stopped before it gave a result.

## What the fixture's callbacks showed, with older builds

- A tap at (210, 480) opened row 108, the row under it, in 3 of 3 taps.
- A settled scroll of 250 ms ended in `touch:up` and moved the list by 573 pt, in 2 of 2.
- With a 400 ms stall, 2 of 2 settled scrolls ended in `touch:cancel`, because a faulty check gave them up. A settled lift under a stall is not proven.
- Closing stdin during a drag gave `touch:cancel`, 1 of 1.
- **SIGKILL of `simctl` left a finger down.** The process that sent the contact died with it.
- Guest HID dispatch works while `com.apple.coredevice.dtuhidd.active` is 1. The e2e driver documents that the legacy host port can then drop input.

## Design

`simctl spawn` starts the **supervisor**. It starts the **sender** as its direct child, in a session of its own.

| Event | What happens |
| --- | --- |
| The sender refuses before the touch-down | It never wrote `D`. The supervisor sends nothing. |
| The sender dies with the finger down | The supervisor reaps it, then sends one touch-cancel. |
| The sender hangs or is suspended | At the deadline the supervisor kills it, reaps it, then sends one touch-cancel. No move can follow. |
| The supervisor dies | The sender hears the end of the link, or finds that its parent changed, and cancels its own contact. |
| The host closes stdin, aborts or dies | The supervisor sends a stop byte, and the sender cancels its own contact. |

- `D` comes right before the touch-down. Only one refusal can follow it: the sender was held up in between, and the reading of the app in front is old.
  The sender then writes `E`, so a refused contact does not cause a cancel.
- Only a child that `waitpid` still reports is signalled. Its process id cannot belong to another process before it is reaped.
  The child reads `getppid` to notice that the supervisor died, and signals nothing. And the supervisor resets an inherited `SIGCHLD` disposition, which could reap the child by itself.
- `expectedPid` is required. The app in front is read right before the touch-down. A read that takes more than 100 ms refuses.
- Each event after the touch-down is preceded by a check of the stop, the app in front, the process that got the touch and the delivery receipt.
- The finger does not lift before the simulator reported the touch-down. After 250 ms without a report the contact is cancelled.
- Success needs a receipt for the touch-down and for the lift, both from `expectedPid`. Nothing is sent again.

`sendSimulatorContact` rejects with `details.dispatched`: `no` if no touch was sent, else `unknown`. An abort rejects after the helper ended.

## Assumptions that a live run must check first

1. **The process in a delivery report is the app's.** The probe saw the reports arrive, but did not print their process id. If it names another process,
   every contact is cancelled as `wrong-receiver`. That is safe, and useless.
2. Touches on the keyboard, a share sheet or a web view may be delivered to another process than the app. They would be refused.
3. A touch-cancel reports a lift. If not, a cancelled contact is reported as `unconfirmed`.
4. `simctl` that dies does not also kill the sender, which has its own session. If it kills both at once, the finger stays down.
5. An answer to attribute 5004 comes from the app's main thread. The settled lift depends on it.
6. The 24 ms cap for a prompt answer is a guess from the earlier report. It has no data.

## Known gaps

- **The check of the app in front cannot be atomic.** The app can change in the time between the read and the touch-down. The receipt then catches it,
  after the wrong app saw a touch-down.
- A sender that is suspended for a short time between a check and the send of one event sends that one event late. The next check then cancels.
- Two processes have two queues to backboardd. The supervisor waits 50 ms after the sender's death before it cancels. That order is not guaranteed.
- A cancel can follow a lift if the sender dies between its lift and `E`. It then ends no contact of ours. Its effect on a finger of someone else is unknown.
- If the supervisor is suspended and the sender hangs, nothing ends the contact.
- If the kernel does not confirm the sender's end within 1 s, the cancel is sent anyway, and the report says so.
- A delivery report does not say which finger it is about. Another touch in the same app at the same moment can pass for ours.
- A changed process that reuses `expectedPid` is not detected. The caller must read the process id for each contact.
- Only the main display is used. Foldables, iPads and landscape were not run. The points stay portrait points in every orientation.
- The entitlement `com.apple.backboardd.touchDeliveryObservation` is private. Only this helper declares it. Review it before it ships.
- Each contact starts two processes. The cost is not known.
- Nothing calls the adapter yet, so the unused-export gate can report it until it is integrated.

## Side effect of the first session

An `open` and `snapshot` batch fell back to XCTest at 07:53:40, and the T3 daemon replaced the installed
`com.callstack.agentdevice.runner.uitests.xctrunner` on this simulator. The previous copy is not recoverable.
Launch the fixture only with a batch of `open` and `apps`. An `open` alone also prepares the runner.

## Order of work

1. `pnpm exec vitest run --maxWorkers=1 packages/platform-apple/src/simulator-input`, then the repeats above. These need no simulator.
2. A live run. T3's bound command can install and open the fixture, but it has no way to run this helper. `probes/first-contacts.ts` starts it with `simctl spawn`,
   which the device rules may not allow. Make it a test that calls `sendSimulatorContact`, or get leave for the probe. Cases: tap, scroll, freeze, wrong process, and stdin, SIGTERM and SIGKILL during a drag.
3. The comparison with the addon of `7c5e40bae292`: 200 and 250 ms, random freezes at the start, middle and end, busy, refresh, drag, taps, search.
   The addon in `/private/tmp/perf-4274-apple.8vVbCW` is older than that commit. Build it from the clean clone.
4. Find why each trial took about 7 s in the harness.
