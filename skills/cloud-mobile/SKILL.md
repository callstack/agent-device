---
name: cloud-mobile
description: Use one hosted iOS simulator or Android emulator when requested or when no suitable local device is available, such as iOS from Linux without a Mac. Use DeviceRouter for hosted testing. Skip local-only requests and generic app testing. For parallel or multi-device tests, use swarm-verify.
allowed-tools: Bash(agent-device:*)
---

# One hosted mobile device

If the user requests parallel or multi-device testing, use `swarm-verify`. If it is missing, share the [setup guide](https://agent-device.dev/docs/agent-setup#test-apps-in-parallel). Do not install it automatically.

For a plan or dry run, check the build and explain the prerequisites. Stop before sign-in, upload or booking.

## Check the target

Run each command separately with the trusted CLI. Replace placeholders with actual values.

```bash
agent-device help remote
```

- Get approval before switching to paid cloud, changing provider, signing in or uploading a build. Never request or print secrets. Never top up the account.
- For iOS, verify a Simulator `.app` and bundle ID. Reject a device IPA. For Android, verify an APK and package name.
- Without a build, offer a Settings smoke test. Confirm this scope before booking.

```bash
agent-device connect cloud list --platform "$platform" --live --json
```

Choose an available offer that matches the platform, device, OS and required capabilities. For a build, require `app-install`. Show the provider, rate, billing units and estimated cost. Get approval for the duration and exact USD cap. If the time limit is below five minutes, stop. Never round up or rebook automatically.

## Book once

Choose a unique random session name. Use it on every session command.

```bash
agent-device session list
agent-device connection status --session "$name" --json
```

Proceed only if the name is unused and status confirms it is disconnected. If ownership is uncertain, leave the session alone. Use the approved offer. Set `build` to the approved file path or leave it empty for Settings. Set `os` only if the offer specifies a version.

```bash
options=()
if [[ -n "${os:-}" ]]; then options+=(--os "$os"); fi
if [[ -n "${build:-}" ]]; then options+=(--needs app-install); fi
```

Substitute the resulting flags directly if commands run in separate shells.
Before booking, verify that the user approved this provider, duration and exact USD cap. If approval is missing or the duration is under five minutes, stop.

```bash
agent-device connect cloud --platform "$platform" --vendor "$vendor" --device "$device" "${options[@]}" --session "$name" --max-minutes "$minutes" --max-usd "$cap" --no-login --json
```

Save `data.cloudSessionId` from the connect result as `cloudSessionId` if present. If connect fails or does not confirm `ready: true`, go directly to cleanup.

## Verify

For an approved build upload, run these commands. If install fails, go directly to cleanup.

```bash
agent-device install "$appId" "$build" --session "$name"
agent-device open "$appId" --session "$name"
```

For the smoke test, skip installation and open Settings instead.

```bash
agent-device open Settings --session "$name"
```

If open fails, go directly to cleanup. Check the requested behavior with a fresh snapshot. Save evidence before the deadline.

```bash
agent-device snapshot -i --session "$name"
agent-device screenshot --session "$name"
```

## Clean up

If you opened an app, run `agent-device close --session "$name"`. For every booking attempt you own, disconnect even after interruption, connect failure or close failure.

```bash
agent-device disconnect --session "$name" --json
```

If release is unconfirmed, alert the user immediately and retry disconnect with the same account. If disconnect omits the charge and you have the cloud session ID, check the cost with the same account. For a provisional charge, wait until `finalBy` before checking again.

```bash
agent-device connection cost "$cloudSessionId" --json
```

Report the device, result, redacted evidence paths, release status and cost. Mark provisional or unknown charges.
