---
title: Device clouds
description: Choose a hosted device provider for agent and CI workflows.
---

Use a device cloud or farm when an agent needs to drive a hosted mobile device without an interactive login. Pick the provider whose account and devices you use:

- [BrowserStack](/docs/browserstack): Android and iOS App Automate sessions over WebDriver.
- [AWS Device Farm](/docs/aws-device-farm): Android and iOS remote-access sessions through AWS.
- [TestMu AI](/docs/testmu): Android emulator, iOS simulator, and real-device sessions over WebDriver.
- [Limrun](/docs/limrun): direct iOS simulator and Android emulator instances.
- [Revyl](/docs/revyl): iOS simulators and Android emulators rented from Revyl's execution API.

## Compare providers

| | BrowserStack | AWS Device Farm | TestMu AI | Limrun | Revyl |
| --- | --- | --- | --- | --- | --- |
| Devices | Android and iOS real devices | Android and iOS real devices | Android emulators and iOS simulators by default; real devices with `--provider-device-type real` | Android emulators and iOS simulators | Android emulators and iOS simulators |
| Ships as | Built in | Built in; needs the AWS CLI | The `@agent-device/testmu` plugin | Built in | The `@agent-device/revyl` plugin |
| Credentials | `BROWSERSTACK_USERNAME`, `BROWSERSTACK_ACCESS_KEY` | The AWS CLI credential chain, such as `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_REGION` | `LT_USERNAME`, `LT_ACCESS_KEY` | `LIMRUN_API_KEY` (optional `LIMRUN_REGION`), or `LIM_*_INSTANCE_*` for an existing instance | `REVYL_API_KEY` (optional `REVYL_API_URL` for another Revyl backend) |
| Device allocated on | `open` | `open` | `open` | First device command, such as `install` or `open` | First device command, such as `open` |
| App source | `--provider-app`: `bs://` reference, HTTP(S) URL, or local path | `--aws-app-arn` upload ARN; no install after allocation | `--provider-app`: `lt://` reference, HTTP(S) URL, or local path | `install <id> <path-or-url>`, or `open <asset-name>` for an uploaded asset | `--provider-app`: a public HTTPS URL only, installed when the device starts |
| Artifacts after `close` | Video, Appium and device logs, dashboard and public links | Video and log files, once AWS finalizes them | Video, Appium, device, network, and command logs, screenshots, dashboard link | None | None |
| Port reverse | No; use BrowserStack Local | No | No | Android over ADB; not on iOS | No; publish the app server at a public URL |
| Live `network dump` | No; the provider owns the network path | No; the provider owns the network path | No; the provider owns the network path | Yes | No; the provider owns the network path |

## Shared workflow

Every provider runs through the local `agent-device` daemon. `connect` checks your credentials and configuration, then saves non-secret connection state; it does not allocate a device. BrowserStack, AWS Device Farm, and TestMu AI allocate a hosted session on `open`. Limrun allocates an instance on the first device command, such as `install` or `open`. Revyl allocates a device on the first device command, usually `open`.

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

## Retrieve artifacts after close

Before `close`, save the lease ID and run ID from the connection you used. Use the same daemon and tenant that produced the artifacts. An explicit `--lease-id` or provider session ID uses the saved connection's endpoint when you name its session. A provider-session lookup uses the named cloud connection's provider unless you pass `--provider`. Pass the producing `--run-id` with either selector.

For a standalone lookup, choose an unused `--session` name. For a remote daemon, set `AGENT_DEVICE_DAEMON_BASE_URL` and `AGENT_DEVICE_DAEMON_AUTH_TOKEN` for the producing daemon. For a local provider profile, use the producing daemon's state directory. If you used `--state-dir` to select it, pass the same value again.

Pass the producing lease and run IDs to list retained daemon artifacts. For provider-hosted artifacts by lease, also pass `--provider <provider>` (see [Compare providers](#compare-providers)). If `close --json` returns a provider session ID, use that ID with the provider and original run:

```bash
agent-device artifacts --session artifact-lookup --tenant "$PRODUCING_TENANT" --lease-id "$PRODUCING_LEASE_ID" --run-id "$PRODUCING_RUN_ID" --json
agent-device artifacts --session artifact-lookup --tenant "$PRODUCING_TENANT" --provider "$PRODUCING_PROVIDER" --provider-session "$PROVIDER_SESSION_ID" --run-id "$PRODUCING_RUN_ID" --json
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

## Expo Simulators

[Expo Simulators](https://docs.expo.dev/preview/simulators/introduction/) runs Android Emulators and iOS Simulators on EAS. It is not an `agent-device` provider: an Expo Simulators session provisions its own `agent-device` daemon, and you run the same commands inside the session through `eas simulator:exec`:

```bash
eas simulator:exec npx agent-device@latest open com.example.app --platform ios
eas simulator:exec npx agent-device@latest snapshot -i
```

Expo Simulators is a limited-access preview. For session setup, see Expo's [agent-device guide](https://docs.expo.dev/agents/agent-device/) and [Drive the device](https://docs.expo.dev/preview/simulators/how-to/drive-the-device/).
