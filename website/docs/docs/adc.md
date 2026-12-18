---
title: ADC
---

ADC provides Android phones and Android TVs. Install Android SDK Platform-Tools on the Mac or Linux host running the daemon. Each lease uses a private ADB server. `settings text-size` reads the device font scale. `settings location on|off`, `settings appearance` and `settings locale` change the leased device as they change a local Android phone. `settings permission` changes only the session app: open the app first, and do not name another app with `--app`. `settings location set` needs an emulator and fails with `UNSUPPORTED_OPERATION` and reason `unsupported-device-kind`. Other settings are unavailable on ADC devices.

From a checkout containing the ADC plugin on `0.22`, you can build and install the plugin before its npm release.

```bash
pnpm --filter @agent-device/adc pack --pack-destination /tmp
agent-device plugins add /tmp/agent-device-adc-0.22.0-dev.2.tgz
```

### Rent a device

Create an ADC workspace API key under Cloud Devices on [Callstack Platform](https://platform.callstack.com). Set `ADC_API_KEY` in the daemon environment, then connect and open an app.

```bash
agent-device connect adc --platform android --target tv --session tv
agent-device open com.android.tv.settings --session tv
# Prints the first interactive snapshot; refs vary.
agent-device disconnect --session tv
```

Use `--target mobile` for a phone. The provider verifies the workspace key at connect time, creates the lease on first use and releases it on teardown. Direct bookings have a two-hour maximum from creation. For a self-hosted ADC instance, set `ADC_API_URL` to its trusted HTTPS origin. Both connection modes verify the WebSocket endpoint against this origin.

### Attach to an existing lease

The lease owner creates a lease with its ADC workspace key and calls `POST /v2/leases/{id}/access` when the lease becomes active. Give the client the returned `websocket_url` as `ADC_ADB_WEBSOCKET_URL` and the lease's `token` as `ADC_LEASE_TOKEN`. Use a daemon environment containing only these scoped credentials for ADC. Start a separate daemon state directory for each attached lease.

Run the same connect, open and disconnect commands with the leased form factor. Disconnect closes your local ADB tunnel. The lease owner handles release and billing.

### Read performance data

On an open session, use the same commands as on a local Android device. Pass the session name of your lease; these examples use `phone`:

```bash
agent-device perf frames --json --session phone
agent-device perf memory sample --json --session phone
agent-device perf memory snapshot --kind android-hprof --out ./heap.hprof --session phone
```

These commands run over the lease's ADB connection. A heap snapshot downloads an HPROF file to the daemon host; the app must permit heap dumps. Reading frame statistics resets the app's frame counters, as it does locally. Simpleperf CPU profiles and Perfetto traces are unavailable on ADC devices. `perf cpu profile start --kind simpleperf` and `perf trace start --kind perfetto` fail with `UNSUPPORTED_OPERATION` and reason `unsupported-provider-mode`. `perf cpu profile report --kind simpleperf` fails the same way, with a hint that ADC devices record no profiles.
