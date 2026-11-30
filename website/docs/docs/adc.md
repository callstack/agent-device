---
title: ADC
---

ADC provides Android phones and Android TVs. Install Android SDK Platform-Tools on the Mac or Linux host running the daemon. Each lease uses a private ADB server. `settings text-size` reads the device font scale; ADC sessions do not write settings.

From a checkout containing the ADC plugin on `0.22`, you can build and install the plugin before its npm release.

```bash
pnpm --filter @agent-device/adc pack --pack-destination /tmp
agent-device plugins add /tmp/agent-device-adc-0.22.0-dev.2.tgz
```

### Book through agent-device cloud

Agent-device cloud can book an ADC phone or TV for you. You need no ADC account or `ADC_*` variables. Install the plugin from the tarball above (after its npm release, use `agent-device plugins add @agent-device/adc`), then sign in with `agent-device auth login` or set `AGENT_DEVICE_CLOUD_API_KEY`.

```bash
agent-device plugins add /tmp/agent-device-adc-0.22.0-dev.2.tgz
export AGENT_DEVICE_SESSION=tv
agent-device connect cloud --platform android --vendor adc --device android-tv --os "Android 14"
agent-device open com.android.tv.settings
agent-device snapshot -i
agent-device disconnect
```

Use `--device android-phone` for a phone. `--device` and `--os` are optional. Without `--vendor`, the cloud API can also select ADC, but only while the plugin is installed. With `--vendor adc` and no compatible plugin, `connect` fails with `cloud_adc_plugin_required` before the cloud API starts a device. Install the plugin and retry.

The CLI stores the lease token with the other cloud session credentials and never prints it or the live viewer link. Pass `--show-viewer` to open the viewer in your browser. The connection runs in its own local daemon, and `disconnect` ends the cloud session before it stops that daemon. See [Rent a cloud device](/docs/commands#rent-a-cloud-device) for budgets, spend caps, and failure reasons.

### Rent a device

Create an ADC workspace API key under Cloud Devices on [Callstack Platform](https://platform.callstack.com). Set `ADC_API_KEY` in the daemon environment, then connect and open an app.

```bash
agent-device connect adc --platform android --target tv --session tv
agent-device open com.android.tv.settings --session tv
agent-device snapshot -i --session tv
agent-device disconnect --session tv
```

Use `--target mobile` for a phone. The provider verifies the workspace key at connect time, creates the lease on first use and releases it on teardown. Direct bookings have a two-hour maximum from creation. For a self-hosted ADC instance, set `ADC_API_URL` to its trusted HTTPS origin. Both connection modes verify the WebSocket endpoint against this origin.

### Attach to an existing lease

The lease owner creates a lease with its ADC workspace key and calls `POST /v2/leases/{id}/access` when the lease becomes active. Give the client the returned `websocket_url` as `ADC_ADB_WEBSOCKET_URL` and the lease's `token` as `ADC_LEASE_TOKEN`. Use a daemon environment containing only these scoped credentials for ADC. Start a separate daemon state directory for each attached lease.

Run the same connect, open and disconnect commands with the leased form factor. Disconnect closes your local ADB tunnel. The lease owner handles release and billing.
