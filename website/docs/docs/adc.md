---
title: ADC
---

ADC provides Android phones and Android TVs, and [OpenHarmony phones](#openharmony-through-devicerouter) through DeviceRouter. ADC devices are virtual devices, not physical phones. Install Android SDK Platform-Tools on the Mac or Linux host running the daemon. Each lease uses a private ADB server.

The private server sets `ADB_BURST_MODE=1` regardless of your shell setting. When both ends support `delayed_ack`, ADB can send multiple chunks of an APK before waiting for a reply. This setting leaves your local ADB server unchanged.

`settings text-size` reads the device font scale. `settings location on|off`, `settings appearance` and `settings locale` change the leased device as they change a local Android phone. `settings permission` changes only the session app: open the app first, and do not name another app with `--app`. `settings location set` is not supported on ADC devices and fails with `UNSUPPORTED_OPERATION` and reason `unsupported-device-kind`. Use an Android emulator for it. Other settings are unavailable on ADC devices.

The Android features on this page require version 0.22.11 or later of both `agent-device` and `@agent-device/adc`. Install the ADC plugin from npm.

```bash
agent-device plugins add @agent-device/adc
```

### Android builds

Include `arm64-v8a` libraries for ARM64-only images. An x86_64-only APK cannot run on those images. Starting with 0.22.11, the plugin sets the `adb install` timeout based on APK size, from 120 to 300 seconds including transfer. The largest APK that fits depends on upload speed. For large development builds, remove unused ABIs or use a smaller test APK.

The lease uses a private ADB server. The device may be absent from your default `adb devices` list.

### OpenHarmony through DeviceRouter

You can book a single-use OpenHarmony 7.0 ARM64 phone with a DeviceRouter account if `agent-device connect cloud list --live` lists `openharmony-phone`.

You need version 0.22.13 or later of `agent-device`, `@agent-device/adc` and `@agent-device/harmonyos`, and the OpenHarmony SDK's `hdc` on PATH. `connect cloud` installs a missing HarmonyOS plugin. If `hdc` is missing, or a plugin is missing or too old, it tells you before it books anything. It does not check the `hdc` version.

```sh
agent-device connect cloud --platform harmonyos --vendor adc --device openharmony-phone --os 7.0 --needs device-eu --max-minutes 10 --max-usd 0.50 --session oh
agent-device screenshot --session oh
agent-device disconnect --session oh
```

The guest supports HAPs and has loopback-only networking. Use the same session for each command. The direct ADC instructions below cover Android.

Each lease uses a private HDC server, so the phone is absent from your own `hdc list targets`. The server stops when you disconnect, when the connection drops or when the daemon ends.

- **Shared machines:** HDC accepts only TCP, so the private server listens on a loopback port. Another user of the same machine can connect to it and control the leased phone. Book OpenHarmony phones only from a machine whose users you trust.
- **A phone on USB:** every HDC server looks for USB phones. Run `hdc start` before you connect if your own HDC server must keep a phone that is plugged in.

### Rent a device

For Android phones without an ADC account, [compare hosted providers](https://router.agent-device.dev/providers) and [book through DeviceRouter](/docs/device-clouds#devicerouter).

Create an ADC workspace API key under Cloud Devices on [Callstack Platform](https://platform.callstack.com). Set `ADC_API_KEY` in the daemon environment, then connect and open an app.

```bash
agent-device connect adc --platform android --target tv --session tv
agent-device open com.android.tv.settings --session tv
# Prints the first interactive snapshot; refs vary.
agent-device disconnect --session tv
```

Use `--target mobile` for a phone. The provider verifies the workspace key at connect time, creates the lease on first use and releases it on teardown. Direct bookings have a two-hour maximum from creation. For a self-hosted ADC instance, set `ADC_API_URL` to its trusted HTTPS origin. Both connection modes verify the WebSocket endpoint against this origin.

If the connection to an Android device drops, agent-device connects to the same device again for up to 30 seconds. The phone and its apps stay, and port forwarding is restored after the reconnect. A dead connection is noticed after 25 to 30 seconds.

- **The command that the drop interrupted** fails. agent-device never repeats a command that changes the device, because it may have run. Take a new snapshot, then continue from what the screen shows.
- **A command sent during the reconnect** fails with reason `adc-tunnel-reconnecting`. Wait 5 seconds, take a new snapshot, then continue.

If the device does not come back, the session ends. The daemon keeps ownership of the device until ADC confirms release. An OpenHarmony session ends at the first drop.

### Attach to an existing lease

The lease owner creates a lease with its ADC workspace key and calls `POST /v2/leases/{id}/access` when the lease becomes active. Give the client the returned `websocket_url` as `ADC_ADB_WEBSOCKET_URL` and the lease's `token` as `ADC_LEASE_TOKEN`. Use a daemon environment containing only these scoped credentials for ADC. Start a separate daemon state directory for each attached lease.

Run the same connect, open and disconnect commands with the leased form factor. Disconnect closes your local ADB tunnel. The lease owner handles release and billing.

### Connect a development build to local Metro

With a local daemon, start Metro in your app’s project directory. Install the Android development build on the ADC session. From the same directory, open the app with your package name, port and session name.

```bash
agent-device open com.example.app --metro-port 8081 --session phone
```

The client verifies the Metro project. The ADC plugin forwards the port through the lease’s private ADB server. Close the app session or disconnect to remove the forwarding. You don’t need a public tunnel or a separate `adb reverse` command.

### Read performance data

On an open session, use the same commands as on a local Android device. Pass the session name of your lease; these examples use `phone`:

```bash
agent-device perf frames --json --session phone
agent-device perf memory sample --json --session phone
agent-device perf memory snapshot --kind android-hprof --out ./heap.hprof --session phone
agent-device perf cpu profile start --kind simpleperf --out ./cpu.perf.data --session phone
agent-device perf cpu profile stop --kind simpleperf --out ./cpu.perf.data --session phone
agent-device perf cpu profile report --kind simpleperf --out ./cpu-report.json --session phone
agent-device perf trace start --kind perfetto --out ./app.perfetto-trace --session phone
agent-device perf trace stop --kind perfetto --out ./app.perfetto-trace --session phone
```

These commands run over the lease's ADB connection, including a stop or cleanup in a later command. Artifacts download to the daemon host. A heap snapshot needs an app that permits heap dumps. Reading frame statistics resets the app's frame counters, as it does locally.

ADC can close one shell stream and keep the lease. `perf frames` then reads the frame statistics once more. Other commands fail with `COMMAND_FAILED`, `adbFailure: connection_dropped` and `retriable: true`, because the command may already have run on the device.

`stop` ends the capture, downloads its artifact and deletes the device file. If the deletion cannot be confirmed, `stop` fails with reason `cleanup-unconfirmed`. Run `stop` again with the same output path: it repeats only the device file deletion, never stops the profiler twice, and returns the first stop's result. The download is yours once `stop` has pulled it. `perf cpu profile report` then summarizes the stopped Simpleperf profile on the same lease device; keep the profile at its stop path until the report runs. If the lease no longer holds that device, the report fails with `DEVICE_NOT_FOUND`.

The device must provide the `simpleperf` or `perfetto` binary; otherwise start fails with `UNSUPPORTED_OPERATION`. Simpleperf records only debuggable or profileable apps, in the app's own context with `--app`, whatever the device's perf hardening. For any other app, start fails with `COMMAND_FAILED` and a hint to use a debuggable or profileable build. Perfetto needs the device's trace service.

Stop a capture before you disconnect. Disconnect stops the profiler and deletes its device file before it releases the lease. Like other session resources, a cleaned capture adds nothing to the close output: close reports only the cleanup steps that failed. If the lease connection ended first, that cleanup cannot reach the device. Without the connection, a session-ending `close` skips the app stop, reports only the cleanup steps that failed, ends the session and releases the lease. An app-only stop or kill cannot succeed without a live connection. The capture record stays `cleanup-pending` with reason `cleanup-unconfirmed`. A daemon restart ends the lease connection too; the daemon keeps the capture record but cannot clean the device. In both cases the profiler stops by itself after one hour, and its file stays on the device.

### Stream app logs

Use the same `logs` commands as on a local Android device:

```bash
agent-device logs start --session phone
agent-device logs read --session phone
agent-device logs stop --session phone
```

`logs` streams `logcat` for the session's app over the lease's ADB connection, including the process lookups after an app restart and the stop in a later command. The stream starts at the device time of `logs start`, read to the millisecond or finer, so lines an earlier session left in the device buffer are not included. Each line starts with its device time, which `logs read --json` reports as `timestamp`. `logs start` fails with `COMMAND_FAILED` when the device cannot report that time or does not answer.

If ADB reports an unauthorized or missing device, a running stream keeps polling until the app process answers again. If `logs stop` fails with `cleanup-pending`, run it again.

After a reconnect, a running stream continues and can repeat lines that it wrote before the drop. If the device does not come back, the stream enters the `failed` state with reason `owner-unavailable`. While the session is still open, new `logs` commands fail without probing local ADB. This includes `logs path` and `logs stop`.

When the lease ends, the session ends with it. `logs read` reports reason `provider-instance-ended`, and a new `logs start` fails with `SESSION_NOT_FOUND`. Reconnect to ADC and open the app again before starting a new stream.

Stop a log stream before you disconnect. A daemon restart also ends the lease connection. The lines written before the connection ended stay in the session's `app.log`.

Screen recording is unavailable on ADC devices: `record start` fails with `UNSUPPORTED_OPERATION` and reason `unsupported-provider-mode`.
