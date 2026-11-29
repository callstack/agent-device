# Android press escape guard on a late Chrome → Settings switch, 2026-11-30

Evidence for #5034: the paired run the #5060 wrap-up asked for. On current
`main` (0ca49d238, after #5211's shared post-dispatch focus read), a single
`press` on Chrome's Settings > Notifications row still passes the escape guard
while the system Settings app takes the foreground — the late-switch window
from the report persists. A control row that never leaves Chrome never
triggers the guard.

## Device and build

- Pixel 6 AVD (`rn_test`), Android 16 (API 36), arm64-v8a, emulator-5554.
  The report used a Pixel 9 AVD on the same Android generation; the model
  differs, the transition being measured does not.
- Chrome 133.0.6943.137 (com.android.chrome). Note: typing
  `chrome://settings/notifications` into the omnibox fails with
  ERR_INVALID_URL on this build; the row is reached through
  Chrome's ⋮ menu → Settings.
- `agent-device` built from this checkout (`main` at 0ca49d238), run as
  `node bin/agent-device.mjs` with `ANDROID_SERIAL=emulator-5554`, session
  app `com.android.chrome`.

## Method

Paired legs, one press per rep, against Chrome's Settings root page
(`org.chromium.chrome.browser.settings.SettingsActivity`):

- **Transition leg (11 reps)**: press the `Notifications` row. The row's
  handler launches `com.android.settings/com.android.settings.Settings$AppNotificationSettingsActivity`.
- **Control leg (5 reps)**: press the `Theme` row, which opens an in-app
  dialog and never leaves Chrome.

Each rep took a fresh snapshot (the back-navigation between reps expires the
previous ref frame), resolved the row by label, dispatched `press <ref>`
without `--settle`, and read the outcome from the CLI. An on-device poller
sampled `dumpsys window` `mCurrentFocus` continuously (60–80 ms cadence,
90 samples) from just before the press, so every rep has an upper-bounded
focus-flip window: the uptime of the last sample still naming
`com.android.chrome` and the first naming `com.android.settings`. The poller
is read-only and cannot influence the guard.

## Results

Transition leg — 9 of 11 passes, 2 refusals:

```
T0  PASS  flip in [1249.91, 1250.03]
T1  PASS  flip in [1270.92, 1271.10]
T2  PASS  flip in [1278.74, 1278.98]
T3  PASS  flip in [1287.40, 1287.54]
T4  PASS  flip in [1295.24, 1295.30]
T5  PASS  flip in [1303.61, 1303.68]
T6  PASS  flip in [1310.79, 1310.90]
T7  FAIL  flip in [1318.95, 1319.10]
T8  PASS  flip in [1326.17, 1326.30]
T9  FAIL  flip in [1334.39, 1334.54]
T10 PASS  flip in [1341.92, 1341.97]
```

The two failures are the guard working as designed — the command failed with
`press @e25 left com.android.chrome and foregrounded com.android.settings.
The tap likely escaped the app.` In the nine passes the guard answered from a
read that still named `com.android.chrome`, and the foreground flipped to
`com.android.settings` afterwards. The flip windows are upper bounds at the
poller's cadence: 50–240 ms after the last chrome-naming sample, consistent
with the report's ~150 ms transition. The press command itself returns in
256–387 ms, so the shared post-dispatch read and the transition overlap: two
of eleven reads landed after the flip, nine before.

Control leg — 5 of 5 passes, and the focus stayed on
`com.android.chrome` for every sample of every rep. The guard did not fire
once on an in-app press.

## What this means for #5034

- The late-switch window survives #5211 on this scenario, matching that
  change's own "Outcomes do not change" summary: the guard still answers from
  exactly one post-dispatch focus read, and a transition that completes after
  that read but before any follow-up observation is missed.
- The pass/refuse split across identical reps shows the race is
  timing-dependent rather than deterministic — neither a faster read nor a
  second fixed delay is measured here; this run only characterizes the
  current behavior.

## Reproduction notes

- Per rep the harness ran, in order: focus pre-check, `snapshot -i`, poller
  start, `press <ref>`, post-focus read, `input keyevent 4`, back-focus read.
  Raw per-rep logs (press output, poller samples) were kept out of the tree;
  the table above is the summarized record.
- Chrome's first run was walked once (sign-in dismissed, notification
  permission declined) before the runs; no other state was changed.
