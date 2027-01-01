---
title: Device clouds
description: Compare cloud simulators and physical device farms for agent testing. Run iOS tests from Linux CI and save screenshots or video for pull requests.
---

[Compare iOS simulator and Android emulator providers](https://router.agent-device.dev/providers) by price per minute, median time to connect, isolation and capabilities. You can compare offers without signing in.

Book a hosted device through [DeviceRouter](#devicerouter) or use your own provider account.

## Cloud simulators or a physical device farm?

| What you need to test | Where to run it |
| --- | --- |
| Check a UI change on every pull request | Use a cloud simulator or emulator with a compatible build. A Linux runner can drive a remote iOS simulator. |
| Verify camera hardware, Bluetooth or thermal behavior | Choose a physical device farm that exposes the hardware you need, or use a device you control. |
| Keep a signed-in test environment between runs | Use a device you control or a provider with explicit state restoration. A new hosted session can start clean. |

For an iOS simulator, build the app for the simulator on a Mac or use an existing simulator build. A device IPA targets physical hardware.

## DeviceRouter

[DeviceRouter by Callstack](https://agent-device.dev/router) lets you choose a provider or have it find the lowest available rate for your iOS, Android or OpenHarmony device.

For CI, install the provider plugins with `agent-device plugins add @agent-device/router` before booking. If automatic installation fails, the CLI can still book a more expensive device. Use `--vendor` to require a specific provider. For Limrun Android, install Android SDK Platform-Tools on the machine running agent-device and put `adb` on PATH. For OpenHarmony, `connect cloud` adds the HarmonyOS plugin, and you install `hdc`.

- **Choose a provider.** [Compare rates and capabilities](https://router.agent-device.dev/providers). After sign-in, run `agent-device connect cloud list --live` to see provider IDs. Add `--vendor <id>` to `agent-device connect cloud` to use only that provider. For example, `--vendor limrun` keeps the request on Limrun even if another provider has capacity.
- **Let DeviceRouter choose.** Leave out `--vendor`. DeviceRouter tries matching providers in order of price per minute, lowest first. Use `--device`, `--os` and `--needs` to narrow the matches.

**What will I pay?** The provider sets the rate. `--max-usd 0.50` caps the entire session at $0.50. If the cheapest match is full, the next provider may cost more. The cap still applies. [See a 90-second example and how credit holds work](https://router.agent-device.dev/pricing#session-cost).

DeviceRouter is in paid Early Access for business use. [Join the waitlist](https://agent-device.dev/router) and wait for approval.

Available providers:

| Provider | Platforms | Needs |
| --- | --- | --- |
| [Expo Simulators](#expo-simulators) | iOS and Android | Works out of the box |
| Limrun | iOS and Android | `@agent-device/router` |
| Revyl | iOS and Android | `@agent-device/router` |
| ADC | Android, including Android TV | `@agent-device/router` |
| ADC | [OpenHarmony](/docs/adc#openharmony-through-devicerouter) (when enabled) | `@agent-device/router`, `@agent-device/harmonyos` and `hdc` |
| run.cloud | iOS and Android | `@agent-device/router` |
| Your own device pool, through Simlock | The devices in your pool | An explicit `--vendor` |

Expo Simulators and Simlock pools need no plugin. The table shows which capabilities you can request with `--needs` on each platform.

| Provider | Platform | Capabilities |
| --- | --- | --- |
| Expo Simulators | iOS | `app-install`, `viewer`, `startup-app-url`, `expo-go`, `metro-tunnel` |
| Expo Simulators | Android | `app-install`, `viewer`, `startup-app-url`, `google-play-services`, `metro-tunnel` |
| Limrun | iOS | `app-install`, `viewer`, `startup-app-url`, `metro-tunnel` |
| Limrun | Android | `app-install`, `viewer`, `startup-app-url`, `adb`, `metro-tunnel` |
| Revyl | iOS and Android | `app-install`; no viewer and no start-time app URL |
| ADC | Android phones | `app-install`, `adb`, `viewer`, `metro-tunnel` |
| ADC | Android TV | `app-install`, `adb`, `viewer` |
| ADC | OpenHarmony phones | `device-eu` |
| run.cloud | iOS and Android | `viewer` |

### How do I choose an Android emulator for an AI agent?

Run `agent-device connect cloud list --json` after sign-in. Check the target’s `needs` for every required capability. For example, if you need ADB and a live viewer, look for both `adb` and `viewer`. A supported feature does not guarantee capacity. Skip targets without `book`.

Choose a unique session name for each agent or job. Pass the target’s `book` flags to `agent-device connect cloud --session <name>` with your time and cost limits. Repeat your requirements with `--needs`, for example `--needs adb,viewer`.

If `--platform` is missing, specify the offer’s platform. If `--os` is missing, check for a conflicting `osVersion` default before booking. Use a configuration without that default. A fixed image can show its OS without accepting `--os`. A pool chooses the version and rejects `--os`. If you need to select a specific version, choose an offer whose flags include it.

Use the same `--session <name>` for every device command. If you started the session, run `agent-device disconnect --session <name>` even on failure.

Out of the box `connect cloud` routes to providers agent-device supports natively (Expo Simulators). `@agent-device/router` adds the Limrun, Revyl, ADC and run.cloud plugins in one step. The plugins from this repository match your agent-device release, and the run.cloud plugin is pinned to a release the maintainers vetted. To install run.cloud on its own, use `agent-device plugins add @run-cloud/agent-device`, which picks the vetted release. Do not use `npm install @run-cloud/agent-device`: it does not register the plugin with agent-device.

`connect cloud` installs `@agent-device/router` and keeps its vendor plugins installed. When one of them is missing, it installs them after sign-in and prints one progress line on stderr. A vendor you already installed keeps its version. Removing a single vendor is not supported: the next `connect cloud` installs it again. If the install fails, for example offline or without npm, `connect cloud` prints the command to run on stderr and books from the providers it already has. Copy that command as printed: a source build adds a release tag to it. When the cloud service reports cheaper offers skipped for a missing plugin, `--json` can include `data.cheaperOffers` with `vendor`, `requiredPackage` and `usdPerMinute` for each offer.

### How do I run an iOS simulator from a Linux sandbox?

Run `agent-device` on Linux. The iOS Simulator runs on a remote Mac, so the Linux runner needs no Xcode installation. For your own app, build for the iOS Simulator on macOS and pass the extracted `.app` to the Linux job. An `.ipa` built for an iPhone won’t run in the simulator. To check the connection without an app build, [take a screenshot of Settings](https://router.agent-device.dev/docs/quickstart).

### How can I keep screenshots and video for a pull request?

For a layout change, [save a screenshot](#capture-an-ios-app-screenshot-for-a-pull-request). For a gesture or a transition, choose a device that supports screen recording. If you already have a Mac with a local simulator, you can [capture both files](/docs/commands#media-and-logs) there.

For a hosted device, [check screen recording support](/docs/capabilities#evidence-and-diagnostics-hosted-provider-sessions) before you book. A live viewer does not guarantee a downloadable video. DeviceRouter has no recording filter in `--needs`. To select Limrun, add `--vendor limrun` to the capped `connect cloud` command below.

- **During the session:** On [Limrun](/docs/limrun#record-the-screen), start recording before the interaction. Stop recording before you disconnect to download the MP4. The recording includes the whole screen.
- **After the session:** If you use your own BrowserStack, AWS Device Farm, or TestMu AI account, [retrieve the video after you close the session](#retrieve-artifacts-after-close). The provider can take time to prepare it.
- **Revyl session link:** If you book directly with `connect revyl` on Revyl’s public backend, keep the [session link](/docs/revyl#watch-the-session) from `close`. Members of your Revyl organization can watch the recording there. DeviceRouter sessions do not include this link.

Upload the files you want reviewers to see as CI job artifacts. Check the files for sensitive data before you share them.

### Capture an iOS app screenshot for a pull request

Set `AGENT_DEVICE_CLOUD_API_KEY` from your CI secrets. If you run the example interactively instead, install the CLI and run `agent-device auth login` once before connecting.

Replace `quickstart` with a unique session name for each job. Replace `./build/Example.app` with your extracted iOS simulator build and `com.example.app` with its bundle ID.

```bash
set -e
npm install -g agent-device@latest
agent-device connect cloud --platform ios --needs app-install --max-minutes 10 --max-usd 0.50 --session quickstart
trap 'agent-device disconnect --session quickstart' EXIT
agent-device install com.example.app ./build/Example.app --session quickstart
agent-device open com.example.app --session quickstart
agent-device snapshot -i --session quickstart
agent-device screenshot ./screen.png --session quickstart
```

`--max-minutes` limits how long a session runs, and the cloud service accepts 5 minutes or more; `--max-usd` caps what it can charge. Always run `disconnect`: a session that isn't disconnected bills until its time limit. A session settles on a confirmed `disconnect`; an unconfirmed stop can leave it running until the router's sweep or its deadline ends it, and the charge stays capped by the session's hold.

Run the block in one Bash step. The exit trap disconnects when the step ends, including on failure after a successful connection. Save `screen.png` as a job artifact.

For a separate cleanup step, give each job its own `AGENT_DEVICE_STATE_DIR` and run `agent-device disconnect --all`. It releases every connection saved in that directory, including a booking left by a canceled `connect`, and exits with status 1 if a release failed or is still pending, so you can run it again. With `--json`, `success` only says that the command ran, so a script must use the exit code. Do not judge by `released: false` alone: a session without an active lease shows it too, and the command exits with status 0.

Each session costs the provider's list price per minute, with no markup. Prepaid balance. [See pricing](https://router.agent-device.dev/pricing). For every `connect cloud` option and failure reason, see [Rent a cloud device](/docs/commands#rent-a-cloud-device).

### Check a session’s cost

Run `agent-device disconnect --session <name>` to stop the session and see its Device Router cost. Save the cloud session ID from the output. If the amount is provisional, check it again after the displayed deadline, or later if no deadline is shown. Use the same account and cloud endpoint.

```sh
agent-device connection cost <cloud-session-id> --json
```

Both commands return the receipt in `data.charge` with `--json` when the broker reports one. If disconnect shows no cost, read it with `connection cost`. Use `data.cloudSessionId` for later reads, including sessions that ended at their deadline. To add charges, use `BigInt(charge.usdMicros)` for each settled amount. Use `usd` for display. A pending charge has no amount yet.

If a stop or a charge is pending, the commands wait up to two minutes for each. If the stop is still pending, disconnect exits normally with `released: false` and keeps the connection. Retry disconnect to finish cleanup. If only the charge is still pending, read it later with `connection cost`. If the provider refuses the stop, follow the error message.

Device Router shows waived amounts separately. It charges $0 for device pools and for sessions with your own provider key. Your provider bills key usage separately.

### Metro hot reload

To book an ADC Android phone for Metro, use version 0.22.11 or later of both `agent-device` and `@agent-device/adc`. Without `--vendor adc`, DeviceRouter sends a `metro-tunnel` request to another provider even if you name the device. Replace `metro-phone` with a unique session name for each job.

```bash
agent-device connect cloud --platform android --max-minutes 10 --max-usd 0.50 --vendor adc --needs metro-tunnel --session metro-phone
```

To book Limrun Android instead of ADC, use this command with your unique session name. The `metro-tunnel` capability alone also matches public tunnels.

```bash
agent-device connect cloud --platform android --max-minutes 10 --max-usd 0.50 --vendor limrun --needs metro-tunnel --session metro-phone
```

These steps are for Android on ADC and Limrun. For iOS, see [Connect an app to local Metro on Limrun](/docs/limrun#connect-an-app-to-local-metro).

With a local daemon, start Metro in your project. Install your development APK and open it in the session you booked. Substitute your package name, APK path and Metro port.

```bash
agent-device install com.example.app ./app.apk --session metro-phone
agent-device open com.example.app --metro-port 8085 --session metro-phone
```

The client verifies the project before opening the app. No public tunnel is needed. When you finish, run `agent-device disconnect --session metro-phone` to remove the route and release the device.

- **Limrun Android:** verified live with a development client and Metro over `adb reverse`.
- **Limrun iOS:** verified live. `--metro-port` forwards `localhost:<port>` through the instance's destination tunnel with network inspection off. Network capture uses the same tunnel, so a session that already captures traffic must route Metro through it. See [local Metro on Limrun](/docs/limrun#connect-an-app-to-local-metro).
- **Expo Simulators iOS:** verified live. Run the app in Expo Go and start Metro with `expo start --tunnel`.
- **Expo Simulators Android:** use a development APK that accepts a Metro URL. Start a [public Metro tunnel](https://docs.expo.dev/eas/simulators/how-to/iterate-on-your-code/) with `npx expo start --tunnel` before booking. Install the APK and open the development client link in the app. For example, run `agent-device open <package> "<scheme>://expo-development-client/?url=<encoded-public-metro-url>" --session <name>` with your app’s registered scheme and URL-encoded tunnel URL. Keep the custom scheme when naming a package. A plain HTTP URL can fail if the app has no matching handler. With no package, `agent-device open "http://localhost:8081" --session <name>` can open the browser instead. The emulator’s `10.0.2.2` reaches its remote host, so `--metro-port` alone cannot reach your CI container.
- **ADC Android:** verified live on an Android phone. Fast Refresh preserved app state. `open --metro-port` forwards Metro through the lease’s private ADB server. Metro on ADC Android TV has not been verified. See [local Metro on ADC](/docs/adc#connect-a-development-build-to-local-metro).

## Bring your own account

Pick the provider whose account and devices you use:

- [BrowserStack](/docs/browserstack): Android and iOS App Automate sessions over WebDriver. Install the `@agent-device/browserstack` plugin first.
- [AWS Device Farm](/docs/aws-device-farm): Android and iOS remote-access sessions through AWS. Install the `@agent-device/aws-device-farm` plugin first.
- [TestMu AI](/docs/testmu): Android emulator, iOS simulator, and real-device sessions over WebDriver.
- [Limrun](/docs/limrun): direct iOS simulator and Android emulator instances. Install the `@agent-device/limrun` plugin first.
- [Revyl](/docs/revyl): iOS simulators and Android emulators rented from Revyl's execution API.

## Compare providers

| | BrowserStack | AWS Device Farm | TestMu AI | Limrun | Revyl |
| --- | --- | --- | --- | --- | --- |
| Devices | Android and iOS real devices | Android and iOS real devices | Android emulators and iOS simulators by default; real devices with `--provider-device-type real` | Android emulators and iOS simulators | Android emulators and iOS simulators |
| Ships as | The `@agent-device/browserstack` plugin | The `@agent-device/aws-device-farm` plugin; needs the AWS CLI | The `@agent-device/testmu` plugin | The `@agent-device/limrun` plugin | The `@agent-device/revyl` plugin |
| Credentials | `BROWSERSTACK_USERNAME`, `BROWSERSTACK_ACCESS_KEY` | The AWS CLI credential chain, such as `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_REGION` | `LT_USERNAME`, `LT_ACCESS_KEY` | `LIMRUN_API_KEY` (optional `LIMRUN_REGION`), or `LIM_*_INSTANCE_*` for an existing instance | `REVYL_API_KEY` (optional `REVYL_API_URL` for another Revyl backend) |
| Device allocated on | `open` | `open` | `open` | First device command, such as `install` or `open` | First device command, such as `open` |
| App source | `--provider-app`: `bs://` reference, HTTP(S) URL, or local path | `--aws-app-arn` upload ARN; no install after allocation | `--provider-app`: `lt://` reference, HTTP(S) URL, or local path | `install <id> <path-or-url>`, or `open <asset-name>` for an uploaded asset | `--provider-app`: a public HTTPS URL only, installed when the device starts |
| Artifacts after `close` | Video, Appium and device logs, dashboard and public links | Video and log files, once AWS finalizes them | Video, Appium, device, network, and command logs, screenshots, dashboard link | [HAR file if enabled](/docs/limrun#get-artifacts-and-troubleshoot). [Save the recording during the session](/docs/limrun#record-the-screen). | For a session `connect revyl` rents on the public backend (`https://backend.revyl.ai`), the session's Revyl page with its recording; the same link shows the device live while it runs |
| Port reverse | No; use BrowserStack Local | No | No | Android over ADB; not on iOS | No; publish the app server at a public URL |
| Live `network dump` | No; the provider owns the network path | No; the provider owns the network path | No; the provider owns the network path | Yes | No; the provider owns the network path |

## Shared workflow

Every provider on this page runs through the local `agent-device` daemon. `connect` checks your credentials and configuration, then saves non-secret connection state; it does not allocate a device. BrowserStack, AWS Device Farm, and TestMu AI allocate a hosted session on `open`. Limrun allocates an instance on the first device command, such as `install` or `open`. Revyl allocates a device on the first device command, usually `open`.

A hosted session from `agent-device connect cloud` works differently: the hosted broker allocates the device during `connect`, and `connect` succeeds only after the device answers a readiness check. The next command uses that device without another wait. See [Rent a cloud device](/docs/commands#rent-a-cloud-device) for the budget, progress, and failure reasons.

Every provider follows the same steps:

1. Put provider credentials in CI secrets or another non-interactive credential source.
2. Set `AGENT_DEVICE_SESSION` to a name for this agent or CI job.
3. Run `agent-device connect <provider>` with the provider selectors.
4. Follow the printed next command to install or open the app.
5. Run normal device commands, then `agent-device close` and `agent-device disconnect`.

Every command on a provider connection that takes a session must name it, with `AGENT_DEVICE_SESSION`, `--session <name>`, or a `session` in your config. A command that names none fails with `INVALID_ARGS` and `details.reason: "REMOTE_SESSION_REQUIRED"`, before it leases anything, instead of using the connection that another agent or job on the same machine saved last. This includes `connect` itself.

Each provider accepts only its own provider flags (`--provider-*` and `--aws-*`). A flag the provider does not use fails with `INVALID_ARGS` naming the flag, whether you pass it to `connect`, `client.leases.allocate()`, or a remote-config profile, so no setting is silently dropped.

The generated remote profiles are safe to store as non-secret configuration. They can include app IDs, ARNs, device names, OS versions, and labels, but never provider API keys, access keys, or AWS secret keys.

## Use a provider only through MCP

Run `agent-device connect <provider>` in the same effective state directory before you start `agent-device mcp`. MCP exposes device commands such as `open`, `snapshot`, `close`, and `artifacts`, but not provider `connect` or `disconnect`.

## Change credentials while the daemon runs

A running daemon keeps the BrowserStack, TestMu AI, Limrun, and Revyl credentials it started with. If your shell holds different ones, the first command that allocates a device, such as `open`, refuses before it creates a session. Run `agent-device daemon stop` with the same `--state-dir`, then rerun the command. A shell that sets none of the provider's variables uses the daemon's credentials.

AWS Device Farm reads the AWS CLI credential chain instead, so this check does not apply to it.

## Fill text on hosted WebDriver sessions

On BrowserStack, AWS Device Farm, and TestMu AI, `fill` replaces existing text after it confirms which element received focus. It clears and sends replacement text to that same element. An empty replacement clears the field without sending keys. If clearing fails, no replacement text is sent.

Use `snapshot -i` to confirm the target. If the driver does not support the `/element/active` route, `fill` refuses before tapping. Keyboard visibility alone cannot identify the element to clear. `type` remains append-only. Use `press <target>` followed by `type <text>` only when you want to append text without confirming where it lands.

A `--delay-ms` above zero applies on iOS only. With it, `type` and `fill` send one character per request, and `fill` sends the first character to the confirmed element and the rest to the element that has focus. On Android, the driver writes the whole field at once, so `type` and `fill` send the text in one request.

## Retrieve artifacts after close

After `close`, run `agent-device artifacts --json` to check for the artifacts your provider makes available (see [Compare providers](#compare-providers)). To look up an earlier session, pass its provider session ID:

```bash
agent-device artifacts <provider-session-id> --provider <provider> --json
```

Providers finalize video and log URLs after the session ends. If the lookup reports artifacts as pending right after `close`, retry it a little later.

## NoMac

[NoMac](https://nomac.app) runs hosted iPhone and iPad simulators. Its provider is the [`@nomac/agent-device`](https://github.com/NoMac-app/agent-device-plugin) plugin, which NoMac maintains. Install the plugin, then connect with a NoMac API key:

```bash
agent-device plugins add @nomac/agent-device
export NOMAC_API_KEY=...
export AGENT_DEVICE_SESSION=checkout-ios
agent-device connect nomac
```

For the devices, app installation, and supported commands, see the plugin's [README](https://github.com/NoMac-app/agent-device-plugin#readme). Report plugin problems in [its repository](https://github.com/NoMac-app/agent-device-plugin/issues).

## run.cloud

[run.cloud](https://run.cloud) runs hosted iOS simulators and Android emulators. Its provider is the [`@run-cloud/agent-device`](https://github.com/newly-app/run-cloud-agent-device) plugin, which run.cloud maintains. Install the plugin, then connect with a run.cloud API key:

```bash
agent-device plugins add @run-cloud/agent-device
export RUN_CLOUD_API_KEY=...
export AGENT_DEVICE_SESSION=checkout-ios
agent-device connect runcloud --platform ios
```

Use `--platform android` for an Android emulator. For the devices, app installation, and supported commands, see the plugin's [README](https://github.com/newly-app/run-cloud-agent-device#readme). Report plugin problems in [its repository](https://github.com/newly-app/run-cloud-agent-device/issues).

## Mobilebox

[Mobilebox](https://mobilebox.dev) runs cloud Android phones. Its provider is the [`mobilebox`](https://github.com/mobilebox-dev/mobilebox/tree/main/packages/agent-device) package's plugin (`mobilebox/agent-device`), which Mobilebox maintains. Install the plugin, then connect with a Mobilebox API key:

```bash
agent-device plugins add mobilebox
export MOBILEBOX_API_KEY=...
export AGENT_DEVICE_SESSION=checkout-android
agent-device connect mobilebox
```

For the devices, app installation, and supported commands, see the plugin's [README](https://github.com/mobilebox-dev/mobilebox/tree/main/packages/agent-device#readme). Report plugin problems in [its repository](https://github.com/mobilebox-dev/mobilebox/issues).

## Expo Simulators

[Expo Simulators](https://docs.expo.dev/preview/simulators/introduction/) runs Android Emulators and iOS Simulators on EAS. It is not a provider you connect with your own Expo account: `agent-device connect` reaches it only through [DeviceRouter](#devicerouter). Separately, an Expo Simulators session provisions its own `agent-device` daemon, and you run the same commands inside the session through `eas simulator:exec`:

```bash
eas simulator:exec npx agent-device@latest open com.example.app --platform ios
eas simulator:exec npx agent-device@latest snapshot -i
```

Expo Simulators is a limited-access preview. For session setup, see Expo's [agent-device guide](https://docs.expo.dev/agents/agent-device/) and [Drive the device](https://docs.expo.dev/preview/simulators/how-to/drive-the-device/).
