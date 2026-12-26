# The StoreKit sheets of a Sandbox purchase and the host of each, on the iPhone 12 Pro Max, 2026-12-24

Live run for #5923 (PR #5887): which process hosts the sheets of a StoreKit 2 Sandbox
purchase, and what `snapshot` and `press` do with them at the PR base and head. Device:
iPhone 12 Pro Max (iPhone13,4), iOS 18.1 (22B83), USB UDID `00008101-001E34993A7A001E`,
system language English. App: 小蜜蜂 (`life.stringzhao.little-bee` 0.2.3, StoreKit 2,
Sandbox account `moonwell-sb01@stringzhao.life`). The purchase is the ¥1.00 re-read of the
book 《洗车房开门啦》 (家长 → 恢复购买 and 解锁完整重读 → 去支付 are the two triggers).

Revisions: head `cf8cc9b00a` (tree identical to `1e1a944993`) and base `ae4ea9d06c` (the
PR's merge base), each in its own checkout, built with `pnpm build` and run through its own
`node bin/agent-device.mjs` with `AGENT_DEVICE_STATE_DIR=/tmp/storekit-ev/state-head` and
`state-base`, `AGENT_DEVICE_IOS_TEAM_ID=Q7ABCJT625`,
`AGENT_DEVICE_IOS_BUNDLE_ID=com.stringzhao.agentdevice.runner` (Automatic signing). Each
daemon built the device runner from its own checkout's `apple/runner` sources with Xcode 27.2
(27B52), `iPhoneOS27.2.sdk`: the head build landed in
`~/.agent-device/apple-runner/derived/ios-device/cache-039737d5ce0b2bcf`, the base build in
`cache-7970ba15ccafa488`. Commands below are shown without the wrapper and the common
`--platform ios --udid 00008101-001E34993A7A001E`. Times are UTC+8. The session ran from
`/tmp/storekit-ev`, so its key is `cwd:c8db43429d216943:ios`. Auto-Lock was set to Never for
the run and set back to 30 seconds afterwards.

## Result

- The **purchase confirmation sheet** (`Sandbox`, `¥1.00`, `Purchase`, a `close` button) is
  hosted by **`com.apple.PassbookUIService`** (pid 396, AX root `Wallet`), not by
  `StoreKitUIService`. It is served in place at base and head alike, through the `payment`
  entry that was already registered. The PR changes nothing for this sheet.
- **`com.apple.ios.StoreKitUIService`** (pid 988, AX root `iTunes`) hosts the store's own
  sheets in the same flow: a `Loading…` sheet while a request is pending, and its
  `Cannot Connect` sheet with `Cancel` and `Retry` when the request fails. At base a
  snapshot shows the app behind these sheets with their nodes mixed into the app tree and no
  disclosure. At head they are served in place, with the App Store purchase sheet
  disclosure.
- On the store sheet, a ref press on the `Cancel` button is refused as `target_covered` by
  the sheet's own full-screen `Other 'Cancel'` element. A coordinate press takes effect in
  place. On the confirmation sheet, `press @e11 --settle` on `close` works by ref.

## 1. Which process hosts which sheet

The runner serves a registered host only when `XCUIApplication.state` reports
`runningForeground` (`RunnerTests+CommandDispatch.swift`, `presentedSystemSurfaceHost`), and
it then reads that host's tree. The runner log names the host it resolved and the pid it
read; `devicectl device info processes` maps the pids.

```
$ xcrun devicectl device info processes --device 00008101-001E34993A7A001E   # while the confirmation sheet was up
392    /System/Library/Frameworks/StoreKit.framework/Support/storekitd
396    /Applications/PassbookUIService.app/PassbookUIService
988    /Applications/StoreKitUIService.app/StoreKitUIService
```

Head runner log, the commands served as a system surface (the
`AGENT_DEVICE_RUNNER_COMMAND_ACCEPTED` timestamps are the command start times; a press
lists its pre- and post-action captures):

```
22:02:16  snapshot  Find the Application 'com.apple.ios.StoreKitUIService'   -> read pid 988   (Loading… sheet)
22:05:36  snapshot  Find the Application 'com.apple.ios.StoreKitUIService'   -> read pid 988   (post-action capture of a press, Cannot Connect sheet)
22:18:38  snapshot  Find the Application 'com.apple.PassbookUIService'       -> read pid 396   (confirmation sheet)
22:19:20  snapshot  Find the Application 'com.apple.PassbookUIService'       -> read pid 396
22:20:23  snapshot  Find the Application 'com.apple.PassbookUIService'       -> read pid 396
22:20:39  snapshot  Find the Application 'com.apple.PassbookUIService'       -> read pid 396
22:28:33  snapshot  Find the Application 'com.apple.ios.StoreKitUIService'   -> read pid 988   (Loading… sheet, second purchase)
22:28:35  snapshot  Find the Application 'com.apple.ios.StoreKitUIService'   -> read pid 988
22:28:38  snapshot  Find the Application 'com.apple.ios.StoreKitUIService'   -> read pid 988
22:29:01  press     Find the Application 'com.apple.ios.StoreKitUIService'   -> read pid 988
22:29:03  press     Find the Application 'com.apple.ios.StoreKitUIService'   -> read pid 988
```

Base runner log: three lookups, all `com.apple.PassbookUIService` -> pid 396 (the
confirmation sheet at 22:26:5x). The base registry has no `StoreKitUIService` entry, so no
base command ever resolved it; under the store sheet the base runner read the session app
(pid 1409) and SpringBoard (pid 34).

`appstate` reports the session app only. Under both sheets it answered `runningForeground`
for `life.stringzhao.little-bee`: on iOS 18.1 neither sheet backgrounds the app, which is
why a base snapshot of the store sheet is the app tree and not a `stale_target` repair.

## 2. The confirmation sheet: PassbookUIService, the same at base and head

Trigger at both revisions: `press 463 244` (解锁完整重读) opens the app's own dialog, then
`press 463 329` (去支付) starts the purchase. The sheet appeared between 3 s and about 2 min
later, with the Sandbox request's latency.

Head `cf8cc9b00a`, 22:20:39:

```
$ agent-device snapshot -i --json
"appBundleId": "life.stringzhao.little-bee", "targetActivation": absent, "viewport": {"width": 428, "height": 926}
"warnings": ["This snapshot shows the system Apple Pay sheet presented over the app (hosted out of the app process), not app content. …"]
@e1 [application]  "Wallet"
@e2 [scrollview]   "绘本·洗车房开门啦"
@e4 [statictext]   "小蜜蜂识字 UNRATED"
@e5 [statictext]   "In-App Purchase"
@e6 [statictext]   "¥1.00"
@e7 [statictext]   "One-time charge"
@e8 [statictext]   "For testing purposes only. You will not be charged for confirming this purchase."
@e9 [statictext]   "Account: moonwell-sb01@stringzhao.life"
@e10 [other]       "Sandbox"                [id: header]
@e11 [button]      "close"                   [id: dismiss]  (382, 518 30x30)
@e12 [button]      "Purchase"                [id: footer]   (143, 847 142x34)
$ agent-device appstate --json
"state": "runningForeground"
$ agent-device press @e11 --settle --json              # close, in place
"message": "Tapped @e11 (397, 533)", "targetActivation": absent,
"settle": { "surfaceChange": { "from": "com.apple.PassbookUIService", "to": "app",
           "disclosure": "Before this action the system Apple Pay sheet was presented over the app and it is gone now, …" } }
$ agent-device snapshot -i --json
@e1 [application] "Little Bee" … @e25 [button] "去支付" …        # the app's dialog again, 26 nodes
```

Base `ae4ea9d06c`, 22:26:56, same trigger: `snapshot -i --json` returned the same `Wallet`
tree with the same Apple Pay disclosure and no `targetActivation`; `press @e11 --settle`
answered `Tapped @e11 (397, 533)` with `surfaceChange` `com.apple.PassbookUIService` ->
`app`; the next snapshot was the app's dialog. The head run repeated this three times
(22:18, 22:20, 22:33) with the same output.

## 3. The store sheet: StoreKitUIService, invisible at base, served at head

The store sheet came up twice: at 22:02 as a leftover of an earlier attempt on the same
device (`Loading…`, then `Cannot Connect`), and at 22:28 as the first state of a fresh
purchase (`Loading…`, which the run closed before it resolved).

Base `ae4ea9d06c`, 22:22:48, after `open life.stringzhao.little-bee`: the screen showed the
white `Loading…` sheet (screenshot), and the snapshot showed the app behind it:

```
$ agent-device snapshot -i --json
@e1 [application]     "Little Bee"
@e5 [statictext]      "小蜜蜂"
@e6 [button]          "家长"
@e9 [button]          "开始 · 一"
@e11 [button]         "绘本馆 绘本馆 39 本"
@e12 [other]          "Loading…"               (0, 0 926x428)
@e13 [activity-indicator] "In progress"        (447, 175 32x32)
"warnings": absent, "targetActivation": absent
$ agent-device appstate --json
"state": "runningForeground"
```

22:23:32, after the request failed (`Cannot Connect`, `Cancel`, `Retry`):

```
$ agent-device snapshot -i --json
@e1 … @e11 the app's home nodes …
@e12 [other]          "Cancel"                  (0, 0 926x428)
@e13 [navigation-bar] "Cancel"  [id: AMSUIEngagementView]
@e14 [button]         "Cancel"  [id: left_bar_button_item]  (59, 0 64x44)
@e15 [scrollview]     "Cannot Connect"
@e16 [cell]           "Cannot Connect"
@e17 [button]         "Retry"                   (401, 241 124x29)
"warnings": absent
$ agent-device press 718 248 --verify --json     # a point over the sheet; base dispatches it to the app tree
"message": "Tapped (718, 248)", "evidence": { "nodeCount": 17, "changedFromBefore": false }, no surfaceChange
$ agent-device press 91 22 --verify --json       # the sheet's Cancel by coordinates; dismissed, no surfaceChange
"message": "Tapped (91, 22)", "evidence": { "nodeCount": 11, "changedFromBefore": true }
$ agent-device snapshot -i --json
@e1 … @e11 the app's home nodes, 11 nodes        # sheet gone
```

Head `cf8cc9b00a`, 22:28:35, the first snapshot after 去支付:

```
$ agent-device snapshot -i --json
"appBundleId": "life.stringzhao.little-bee", "targetActivation": absent, "viewport": {"width": 926, "height": 428}
"warnings": ["This snapshot shows the system App Store purchase sheet presented over the app (hosted out of the app process), not app content. …"]
@e1 [application]         "iTunes"
@e2 [other]               "Cancel"                  (0, 0 926x428)
@e3 [navigation-bar]      "Cancel"  [id: AMSUIEngagementView]
@e4 [button]              "Cancel"  [id: left_bar_button_item]  (59, 0 64x44)
@e5 [other]               "Loading…"
@e6 [activity-indicator]  "In progress"             (447, 175 32x32)
$ agent-device appstate --json
"state": "runningForeground"
$ agent-device press @e4 --settle --json          # refused: the sheet's full-screen `Other 'Cancel'` covers the button
"error": { "message": "Ref @e4 is covered by another visible element and cannot be tapped safely",
           "details": { "reason": "target_covered", "coveredBy": { "rect": { "x": 0, "y": 0, "width": 926, "height": 428 } }, "dispatched": "no" } }
$ agent-device press 91 22 --settle --json        # the same button by coordinates, in place
"message": "Tapped (91, 22)", "targetActivation": absent,
"settle": { "hint": "A snapshot capture stalled past the settle budget, so no settled diff is shown. …" }
$ agent-device snapshot -i --json
@e1 [application] "Little Bee" … @e11 [button] "绘本馆 绘本馆 39 本"   # app content, 11 nodes
```

The same two sheets at head 22:02 and 22:05 (first purchase of the evening): `open
life.stringzhao.little-bee --relaunch` returned the `iTunes` / `Loading…` / `In progress`
tree with the App Store purchase sheet disclosure as its initial snapshot; the `Cannot
Connect` state that followed was dismissed with `press 91 22 --verify`, whose post-action
capture was served through the same host:

```
"evidence": { "nodeCount": 1, "changedFromBefore": true,
              "surfaceChange": { "from": "app", "to": "com.apple.ios.StoreKitUIService",
                                 "disclosure": "This snapshot shows the system App Store purchase sheet presented over the app (hosted out of the app process), …" } }
```

That press carried `targetActivation` `stale_target`: earlier snapshots in that session had
already activated the app under the sheet, so its pre-action tree was the mixed app tree.
In the 22:28 run no command activated anything.

## 4. What the run says about the entry

#5923 asks for `com.apple.ios.StoreKitUIService` to be admitted only if a live run shows that
it hosts the purchase sheet, and says the entry is not needed if `com.apple.PassbookUIService`
hosts it. On this device the confirmation sheet is `PassbookUIService`'s, and the existing
`payment` entry already reads and drives it in place at both revisions. What
`StoreKitUIService` hosts here is the store's `Loading…` and `Cannot Connect` sheets. At
base they are invisible as surfaces: the snapshot is the app tree with the sheet's nodes mixed
in, no disclosure, and a press by ref on `Cancel` lands on the app's tree. At head they are
served in place with the disclosure, and a coordinate press dismisses them without
activating the app. The fixture `note` for the entry now says this.
