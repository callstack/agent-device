# The zh-Hans wireless-data alert run for the device vocabulary, on the iPhone 12 Pro Max, 2026-12-07

Live evidence for the wireless-data row: the China-only network permission prompt's
`alert get` labels verbatim, the `alert accept` and `alert dismiss` outcomes, and the
network read-backs. Device: iPhone 12 Pro Max (iPhone13,4), iOS 18.1, Simplified
Chinese preferred, USB UDID `00008101-001E34993A7A001E`. Branch `forge/ios-zh-wireless-data-alert`
(the PR's code head) built with `pnpm build`, run through `node bin/agent-device.mjs`
with `AGENT_DEVICE_STATE_DIR=/tmp/ad-wireless-patch AGENT_DEVICE_IOS_TEAM_ID=Q7ABCJT625`
(Automatic signing; the team's managed wildcard profile covers the runner), so the
runner that answered the prompts was built from this branch's vocabulary table.

The prompt is 允许“<App>”使用无线数据？ with buttons 无线局域网与蜂窝网络 (full
network), 仅限无线局域网 (Wi-Fi only), and 不允许. It is China-exclusive: a grep of
the iOS 26.5 (build 23F77) and iOS 27.1 (build 24A94232) simulator RuntimeRoots'
`System/Library` finds none of its wording in any `.strings` table, so
`RunnerAlertLabelVocabulary.fromSystemStrings` can never supply it and the built-in
device table is the only possible source. Before this branch, `alert accept` answered
`ALERT_BUTTON_NOT_FOUND` on this prompt (the pre-fix refusal is recorded in the PR's
RED evidence); `alert dismiss` already resolved 不允许 through #4859's row.

After a delete-and-reinstall the permission is undecided again; the two probe runs
observed different triggers — the accept run's prompt fired on the app's first
in-app network attempt (run 2), the dismiss run's at the app's first launch (run 3).
Each transcript records its own trigger verbatim.

## 1. The field prompt (Little Bee), answered by `alert accept`

The prompt that motivated the row was live on the device: a fresh install of the
Little Bee app (`life.stringzhao.little-bee`) had shown it since 08:37 and the
pre-patch runner sat wedged on it for 13 hours.

```
$ agent-device alert get --json
{ "items": ["无线局域网与蜂窝网络", "仅限无线局域网", "不允许"],
  "message": "允许“Little Bee”使用无线数据？" }
$ agent-device alert accept --json
{ "success": true, "data": { "message": "accepted" } }   # taps 无线局域网与蜂窝网络
$ agent-device alert get --json
{ "alert": null, "status": "none", "message": "No alert visible" }
```

## 2. The probe's accept cycle

A purpose-built probe (`cc.strzhao.adwireless-probe`, a 联网请求 button firing one
`URLSession` request to `apple.com/library/test/success.json`, a status label showing
the attempt's outcome) makes the permission decidable on demand.

```
$ agent-device press 214 489            # the probe's 联网请求 button — the app's
                                        # first network attempt; this press fired the prompt
$ agent-device alert get --json
{ "items": ["无线局域网与蜂窝网络", "仅限无线局域网", "不允许"],
  "message": "允许“ADWirelessProbe”使用无线数据？" }
$ agent-device alert accept --json
{ "success": true, "data": { "message": "accepted" } }   # taps 无线局域网与蜂窝网络
$ agent-device press 214 489            # the button again, after the grant
# status label afterwards: ok #2: HTTP 404, 110010B
```

The second attempt received an HTTP response with a 110010-byte body: the grant put
the app on the network (the URL itself answers 404 from this network; connectivity is
proven by the response bytes, not the status code).

## 3. The probe's dismiss cycle

```
$ devicectl device uninstall app … cc.strzhao.adwireless-probe && devicectl device install app …
$ agent-device open cc.strzhao.adwireless-probe
$ agent-device snapshot -i
@e1 [alert] "允许“ADWirelessProbe”使用无线数据？"
@e2 [button] "无线局域网与蜂窝网络"
@e3 [button] "仅限无线局域网"
@e4 [button] "不允许"
$ agent-device alert get --json
{ "items": ["无线局域网与蜂窝网络", "仅限无线局域网", "不允许"],
  "message": "允许“ADWirelessProbe”使用无线数据？" }
$ agent-device alert dismiss --json
{ "success": true, "data": { "message": "dismissed" } }  # taps 不允许
$ agent-device press 214 489            # the button again, after the deny
# status label afterwards: fail #1: The Internet connection appears to be offline.
```

The deny read-back records the next request failing offline, matching the prompt's
own warning (关闭无线数据时，部分功能可能无法使用). This run does not exercise the
longer lifecycle: no further attempts and no re-prompt were recorded after it, so the
transcript shows only this request's outcome.

## Run notes

- The alert-route commands (`alert get`/`accept`/`dismiss`) ran through the runner's
  alert channel; the in-app button taps used coordinate presses because this device's
  current runner reports stale AX window geometry after a physical rotation and a
  dismissed alert leaves a springboard window that the press coverage gate sees as
  covering the app (environment observations, not vocabulary behavior).
- The first attempt under an unanswered prompt fails by design; its status label was
  not captured in run 2 (the accept followed immediately).
