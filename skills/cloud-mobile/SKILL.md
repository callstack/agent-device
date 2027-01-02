---
name: cloud-mobile
description: Use one hosted iOS simulator or Android emulator through DeviceRouter when requested or when no suitable local device is available, such as testing iOS from Linux without a Mac. Skip local-only requests and generic mobile testing. For parallel tests, use swarm-verify.
allowed-tools: Bash(agent-device:*)
---

# One hosted mobile device

- Prefer a suitable local device unless the user requests hosting. Respect local-only requests. For multiple devices, use `swarm-verify`.
- Check the simulator `.app` and bundle ID or the Android APK and package name. Reject device IPAs. Without a build, offer a Settings check.
- For a dry run, report prerequisites and stop before sign-in, upload or booking.
- Run each command separately. Read `agent-device help remote`. If sign-in is needed, ask the user to run `agent-device auth login`. Never request secrets.

## Choose and book once

- Run `agent-device connect cloud list --platform <platform> --live --json`. Skip unavailable offers and offers without `book`.
- Use the offer’s `book` flags. Add `--platform` if missing. Never infer `--os` from the display. For a build, require `--needs app-install`.
- Show the provider, rate, billing units and estimated cost. If the offer uses the user’s own provider key, the provider bills separately.
- Pick a unique name. Check `agent-device session list` and `agent-device connection status --session <name> --json`. Proceed only if unused and disconnected.
- Verify user approval for the provider, any upload, duration and exact USD cap. If approval is missing or the duration is under five minutes, stop. Never round up, top up, replace a session or rebook.

```bash
agent-device connect cloud <book flags> --session <name> --max-minutes <minutes> --max-usd <cap> --no-login --json
```

## Verify and release

- Save `data.cloudSessionId` when available. Only after `ready: true`, install and open the approved build or open Settings. Use `--session <name>` on every device command. Check the requested behavior and save a screenshot.
- On success, failure or interruption, run `agent-device disconnect --session <name> --json` for your own booking attempt. If `released: false`, the stop is pending even on exit code zero. Alert the user and retry disconnect with the same account.
- If the charge is missing, run `agent-device connection cost <cloud-session-id> --json` with the saved ID. Recheck provisional charges after `finalBy`. Report the result, evidence path, release status and cost, marking unknown or provisional amounts.
