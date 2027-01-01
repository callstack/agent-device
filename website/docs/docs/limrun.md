---
title: Limrun
description: Drive Limrun iOS and watchOS simulators and Android emulators with agent-device.
---

Use Limrun to run agent-device on remote iOS and watchOS simulators and Android emulators. You need a Limrun API key, or the URL and token of an instance someone else created. Limrun does not use local or physical-device selectors such as `--udid`, `--serial`, or `--device`.

For iOS and Android without a Limrun account, [compare hosted providers](https://router.agent-device.dev/providers) and [book through DeviceRouter](/docs/device-clouds#devicerouter).

## Install the plugin

Install the plugin on the host that runs the daemon.

```bash
agent-device plugins add @agent-device/limrun
```

If the CLI prints an install command in a missing-plugin error, use that command.

After installing or changing a plugin, finish sessions and run `agent-device daemon stop --state-dir <path>` for the matching detached daemon, then retry the command.

The plugin bundles a pinned version of the Limrun SDK. To get SDK fixes, upgrade to a newer agent-device release and install its matching Limrun plugin.

## Set credentials and connect

Export your Limrun API key, for example from CI secrets. Set `LIMRUN_REGION` to pick a region.

```bash
export LIMRUN_API_KEY=...
export AGENT_DEVICE_SESSION=checkout-android
agent-device connect limrun --platform android
```

`--platform android` or `--platform ios` selects the instance type. `connect` checks the credentials for that platform without creating an instance. Set `AGENT_DEVICE_SESSION` to a name for your agent or CI job. Every command on a Limrun connection needs that session name, either through this variable, `--session`, or your config.

Requests agent-device makes with your API key, including instance creation, start their `User-Agent` with `agent-device-cli/<version>` so Limrun can attribute them to agent-device for revenue sharing.

## Create and delete an instance

Use `boot` to allocate an instance explicitly before installing your app. This step is optional: `install` also allocates an instance when needed. If this connection already has an instance, `boot` reuses it.

`devices` lists only this connection's instance, not the simulators or devices on your machine. Like `install`, the CLI allocates an instance first when the connection has none. An SDK call without a lease fails with `DEVICE_NOT_FOUND` and `details.reason: 'provider_instance_unallocated'`.

```bash
agent-device boot
agent-device shutdown
agent-device boot
```

`shutdown` deletes an instance that agent-device created, including its apps and data. The next `boot` creates a fresh instance. Limrun has no stopped instance to resume. If a session is open, use `close --shutdown` to end it and delete its instance. `shutdown` on a connection without an instance creates nothing and fails with `DEVICE_NOT_FOUND` and `details.reason: 'provider_instance_unallocated'`.

For an [existing instance](#drive-an-existing-instance), `boot` attaches and `shutdown` releases the attachment. The instance stays running, and its owner deletes it. `close --shutdown` also releases an attachment or lease allocated with `retainOnClose: true`.

## Drive an existing instance

An agent in a sandbox can drive an instance that someone else created, such as the instance behind a live preview, without your organization's API key. Create the instance where the API key lives, then give the sandbox that instance's URL and token from its `status`:

| Platform | Environment variables |
| --- | --- |
| iOS or watchOS | `LIM_IOS_INSTANCE_URL` (`status.apiUrl`), `LIM_IOS_INSTANCE_TOKEN` (`status.token`) |
| Android | `LIM_ANDROID_INSTANCE_URL` (`status.apiUrl`), `LIM_ANDROID_INSTANCE_TOKEN` (`status.token`), `LIM_ANDROID_INSTANCE_ADB_URL` (`status.adbWebSocketUrl`) |

The `lim` CLI reads the same variables, so one set works for both tools. Set all of a platform's variables or none. With a partial set, `connect` fails, and the daemon lists Limrun as `failed` in `agent-device daemon status` and records `provider_plugin_failed` in `daemon.log`. When neither `LIMRUN_API_KEY` nor an instance credential set is present, the daemon lists Limrun as `dormant` with reason `missing_provider_credentials`. If a command selects the dormant provider, it returns that reason and a credential hint. Set the credentials on the daemon host and restart the daemon.

```bash
export LIM_IOS_INSTANCE_URL=...
export LIM_IOS_INSTANCE_TOKEN=...
export AGENT_DEVICE_SESSION=preview-ios

agent-device connect limrun --platform ios
agent-device open com.example.app
# Prints the first interactive snapshot; refs vary.
agent-device disconnect
```

`connect` checks the instance credentials. agent-device never creates or deletes that instance: `disconnect` leaves it running, and its owner deletes it. When a platform's instance variables are set, they take precedence over `LIMRUN_API_KEY` for that platform.

On an attached Android instance, agent-device does not replace an existing port reverse mapping. If the owner already maps a device port, such as `tcp:8081` for their Metro server, a reverse to that port fails and the owner's mapping stays in place. The error has `details.reason: 'android_port_reverse_rebind_refused'` when `adb reverse --list` shows the mapping; otherwise it is a plain ADB failure.

If your shell's account variables, or its instance variables for the platform you lease, differ from the ones the daemon started with, the first `install` or `open` refuses before it creates or attaches to an instance. See [Change credentials while the daemon runs](/docs/device-clouds#change-credentials-while-the-daemon-runs).

`install` and `reinstall` sync local app files directly to the instance. An attached iOS instance needs its URL and token. An attached Android instance also needs `LIM_ANDROID_INSTANCE_ADB_URL` to connect the provider; the app upload itself uses HTTP. `apps` before the first `open` needs `LIMRUN_API_KEY` to list stored assets. After `open`, `apps` lists the apps installed on the instance without the key. For a signed asset URL, use `install-from-source <url>` in the active session. This path does not need `LIMRUN_API_KEY`.

Use an HTTPS instance URL to download recordings and simulator files. These downloads use the same origin as the instance and refuse redirects.

## Keep idle sessions alive

Limrun ends an instance after its inactivity timeout, which an idle session can reach while a model thinks between steps. Set `LIMRUN_KEEP_ALIVE=1` (or `true`) to ping the instance every 30 seconds while a session is open. Keep-alive is off by default.

Two timers can end an idle Limrun session.

- The session lease. Each command that uses the lease renews it for five minutes. After five minutes without such a command the lease expires, and the daemon ends the session. The next command that uses the lease allocates a new lease, and the app you opened is not restored.
- The Limrun instance. An instance that agent-device creates ends after five minutes without activity, the same window as the lease. An instance you attach to keeps the inactivity timeout it was created with. When a created instance ends, the next command reports why it ended. Run `install` again to start a new instance and reinstall the app, then run `open`. For an attached instance, replace its connection details before you open again. If an attached or booked Android instance does not answer a new connection within 45 seconds, a device command fails with `limrun_attach_unanswered`, because the instance was most likely stopped. `connect limrun` then reports that instance access failed. agent-device reports an attached instance as ended only after its connection is closed for good. If the instance ends while the connection is still reconnecting, the lease ends when its five-minute window expires.

`LIMRUN_KEEP_ALIVE` keeps the instance running past five minutes. It does not renew the lease.

## Run a session from the CLI

A new Limrun instance does not contain your app. Run `install <package-or-bundle-id> <app-path>` before `open`. `install` allocates the instance when needed, so you do not need to run `devices` first.

```bash
export LIMRUN_API_KEY=...
export AGENT_DEVICE_SESSION=checkout-android

agent-device connect limrun --platform android
agent-device install com.example.app ./app.apk
agent-device open com.example.app --relaunch
# Prints the first interactive snapshot; refs vary.
agent-device click 'label="Continue"'
agent-device close
agent-device disconnect
```

For a new iOS simulator, install a simulator build of your app:

```bash
export LIMRUN_API_KEY=...
export AGENT_DEVICE_SESSION=checkout-ios

agent-device connect limrun --platform ios
agent-device install com.example.app ./MyApp.app
agent-device open com.example.app
# Prints the first interactive snapshot; refs vary.
agent-device screenshot ./screen.png
agent-device record start ./session.mp4
agent-device click 'label="Continue"'
agent-device record stop
agent-device close
agent-device disconnect
```

Use a selector from your app's snapshot in place of `Continue`.

For Android, install Android SDK Platform-Tools and put `adb` on PATH on the machine running agent-device. The CLI connects to Limrun over an ADB tunnel. Snapshots use the Android snapshot helper, local installs use HTTP delta sync, and port reverse runs over ADB, including the usual reverse setup for a local Metro server. `push` sends the same broadcast as on a local emulator, with the same payload format.

## Build an iOS app

Specify a scheme and a limit of 1 to 60 minutes. The Limrun SDK waits at most one hour. Preview the [build source](/docs/commands#build-and-verify-an-ios-app) offline, then approve a paid build with the name of your build account key variable. To avoid paying for an idle hosted simulator, build before connecting. With no selected device or booted iPhone or iPad simulator, the CLI saves the app. Use the printed path in the last command.

```bash
unset AGENT_DEVICE_SESSION
agent-device build --builder limrun --platform ios --scheme Demo --max-build-minutes 15
agent-device build --builder limrun --platform ios --scheme Demo --max-build-minutes 15 --build-key-env MY_BUILD_KEY --send-source
agent-device connect limrun --session demo --platform ios
agent-device install /path/to/app.tar.gz --platform ios --session demo
```

At the Git root, Limrun detects the project. In a subfolder, the builder looks for one staged Xcode workspace or project, an Expo dependency in `package.json`, then a workspace or project under `ios/`. A workspace takes precedence over a project in the same folder. For a subfolder app, include a `package.json` at the repository root (a workspace root with its lockfile works) to avoid `no .xcodeproj found`. The upload includes staged files from the whole repository.

Each build uses a fresh Xcode machine with snapshots off. Limrun applies `--max-build-minutes` as the machine’s hard timeout. The machine handles source upload and compilation. Download and simulator verification happen separately. The builder requests machine deletion after compilation and app deletion after download. If the create reply is lost, it checks once for the build ID label and requests deletion if found. An empty lookup can miss a machine that appears later.

A hard timeout reports `limrun_build_time_limit` in `error.details.pluginReason`. An interrupted SDK result reports `limrun_build_stopped`. Compiler failures show up to 20 distinct error lines or the end of the log. With `--env`, output over 4 million characters is not shown, so print less from the build scripts.

If a script does not see a variable from [`--env`](/docs/commands#pass-environment-variables-to-a-build), the build server may be too old to accept it.

## Use an iOS simulator

For nightly and development builds, set `AGENT_DEVICE_LIMRUN_IOS_RUNNER_APP` to the extracted runner `.app` before connecting. Build the runner with Xcode 27 to match Limrun's XCTest version. If the daemon is already running, stop it with `agent-device daemon stop` using the same `--state-dir`, then reconnect.

Use the same snapshot, selector, text-entry, gesture, navigation, clipboard, and alert commands as on a local iOS simulator. Limrun iOS uses the agent-device XCTest runner. The runner reads snapshots with the same accessibility reader as a local iOS simulator, so snapshot output, selectors, and refs match local runs. When that reader cannot serve the screen, for example while a system sign-in sheet is open, the snapshot uses XCTest instead and says so in a warning. `fill` replaces text and `type` appends it; both support `--delay-ms`.

Stop Appium or other XCTest sessions on the simulator before you start, because only one XCTest run can use it at a time. Limrun limits each XCTest run to one hour; close and reopen your session when it reaches that limit.

If startup fails with `limrun_xctest_slot_occupied`, stop the agent-device or Appium session that owns the simulator and wait for its XCTest run to end. If that client has exited and the slot remains occupied, recreate the Limrun instance. If a snapshot fails with `limrun_runner_snapshot_unavailable`, close and reopen your agent-device session. Recreate the instance if captures still fail. Do not reuse snapshot references after a failed capture.

Open your app before taking a snapshot. Snapshots target the app you opened in that session. In the SDK, you can also pass `appBundleId` to the snapshot call. A snapshot without a target app fails.

`install` leaves your app stopped. Use `open` to launch it. To change launch arguments on an app that is already running, use `open --relaunch --launch-args`. Screenshots download as lossless PNG files, and recording downloads the finished MP4 when you stop it. Push notifications use the same command and payload format as local simulators.

## Use an iPad simulator

Set `LIMRUN_IOS_MODEL=ipad` before starting the daemon, then run `agent-device connect limrun --platform ios` and `agent-device boot`. In the Node.js SDK, pass `iosModel: 'ipad'`. For an existing iPad, set `LIM_IOS_INSTANCE_URL` and `LIM_IOS_INSTANCE_TOKEN` before connecting. In both cases, `agent-device devices --json` reports `appleOs: "ipados"`. iPad uses the same simulator runner as iPhone.

## Use an Apple Watch simulator

Limrun provides Apple Watch simulators through its iOS instance API. With `LIMRUN_API_KEY` set, select the Watch model before starting the daemon. To try the built-in Settings app, run these commands.

```bash
export LIMRUN_IOS_MODEL=watch
export AGENT_DEVICE_SESSION=watch
agent-device connect limrun --platform ios
agent-device boot
agent-device open com.apple.NanoSettings
# Prints the first interactive snapshot; refs vary.
agent-device scroll down
agent-device screenshot ./watch.png
agent-device close --shutdown
agent-device disconnect
```

To drive an existing Watch, set `LIM_IOS_INSTANCE_URL` and `LIM_IOS_INSTANCE_TOKEN` before connecting. The provider detects watchOS from the instance. An attached Watch stays running after you disconnect.

For an unpublished build, set `AGENT_DEVICE_LIMRUN_WATCHOS_RUNNER_APP` to the watchsimulator XCTest runner `.app` built from the same checkout with Xcode 27. Stable releases with Watch support download the matching Watch runner automatically. In the Node.js SDK, pass `iosModel: 'watch'` when creating your Limrun runtime.

## Connect an app to local Metro

Start Metro on port 8085 in the project directory. After connecting to Limrun, use the same session for each command.

```bash
agent-device open com.example.app --metro-port 8085
agent-device metro reload
agent-device close
agent-device disconnect
```

Before launch, agent-device checks that `localhost:8085/status` reports a running Metro and a project root matching this directory or its parent or child. Android uses ADB reverse. It reuses an identical existing mapping and leaves it in place on close. It refuses to overwrite a different mapping. iOS uses the instance’s destination tunnel with only `localhost:8085` and inspection disabled. Neither route needs a public URL or a HAR capture. Close or disconnect releases the route that agent-device created. With `--json`, a successful forward includes `data.metroForwardedPort`. To keep local verification and supply your own route, add `--no-metro-reverse`. To skip Metro verification and forwarding, pass `--metro-host` with the port. Android still creates a reverse for a localhost URL unless `--no-metro-reverse` covers its port.

For an Expo development client, agent-device reads the installed app’s `exp+` scheme on the device. On Android, the selected package supplies the scheme. If the scheme is missing or ambiguous, pass the app’s development URL with `--launch-url`. An explicit `<scheme>://expo-development-client/?url=...` opens without writing Android preferences. Encode the Metro address in the URL, for example `http%3A%2F%2Flocalhost%3A8085`. Bare React Native builds must allow writing their dev-server settings through `adb shell run-as`. The default Limrun Android image refuses `run-as` for every app. On such a device, run Metro on port 8081 and open with `--metro-port 8081`: the app uses its default dev-server port, so `open` writes no setting, forwards `tcp:8081` as usual, and reports `data.metroPreferencesNotWritten` with `reason: "android_run_as_unavailable"`. While that forward is active, later opens and deep links in the same session can omit `--metro-port`. Any other port fails with `UNSUPPORTED_OPERATION` and that reason.

On iOS, automatic launch URL discovery for an installed Expo dev client requires an HTTPS Limrun instance URL, one installed owner for its `exp+` scheme, and Metro runtime information. For a plaintext attachment, pass the URL explicitly with `agent-device open <app> --launch-url <url>`. If a launch prompt appears, inspect it with `agent-device alert get` and answer it with `agent-device alert accept --label "<open button>"` or `agent-device alert dismiss --label "<cancel button>"`.

Each instance has one destination tunnel. If [network capture](#capture-session-network-traffic) or an [egress route](#route-hosts-through-the-daemon-host) already uses it on iOS, include `localhost:8085` in `--provider-network-hosts` or `--provider-egress-hosts`, and open with `--metro-host localhost --metro-port 8085` to use that route.

## Read Android performance data

On an open Android session, use the same commands as on a local emulator:

```bash
agent-device perf frames --json
agent-device perf memory sample --json
agent-device perf memory snapshot --kind android-hprof --out ./heap.hprof
```

Frame statistics and memory samples describe the running app. A heap snapshot downloads an
HPROF file to your machine; the app must permit heap dumps. Reading frame statistics resets
the app's frame counters, as it does locally. Native Simpleperf and Perfetto captures remain
unavailable through the Limrun provider.

Android `get text` also uses the shared live text reader when you pass a ref or the selector matches
one element that supports it. Several matches with the same text print the captured text.

## Read iOS memory data

On an open iOS session, read the app's memory:

```bash
agent-device perf memory sample --json
agent-device perf memory snapshot --kind memory-report --out ./memory-report.txt
```

A memory sample waits up to five seconds for the next live sample of the session app. It reports the physical footprint and its peak in bytes, the figures Xcode's memory gauge shows. Footprint is not resident memory, so do not compare it with a local simulator sample. A memory report is a text file with the simulator's `leaks`, `heap -s`, and `vmmap --summary` output for the app process. The app must be running, and only apps you installed can be inspected. For an iOS system app such as Settings, a sample reports unavailable with the reason `limrun_perf_system_app_not_sampled`. One report or stack sample runs at a time on an instance. Frame statistics, memgraph files, CPU profiles, and native traces remain unavailable on Limrun iOS.

## Read iOS app logs

After opening your app, use `logs start` to collect its stdout, stderr, and matching simulator logs. Use `open <app> --launch-console <path>` to capture its initial launch output. Runner logs contain the test results Limrun provides, but native XCTest stdout is unavailable.

Remote simulator logs do not include sender or process image paths. Filters that rely only on those fields cannot match remotely.

On plaintext attachments, app console logs remain available and simulator logs match by bundle ID. Matching by executable name requires an HTTPS Limrun instance URL.

## Change simulator settings

On iOS, `settings` supports `appearance`, `permission`, `location`, `wifi`, `airplane`, `faceid`, `touchid`, `text-size`, `locale`, and `clear-app-state`, with the same arguments as a local simulator. You can also read the current text size. A new locale applies to an app after you run `open <app> --relaunch`.

Wi-Fi and airplane settings change the status-bar appearance; they do not disconnect the simulator. `clear-app-state` stops your app and removes its data. Use `open` when you are ready to launch it again. `reset-keychain`, `mobile-data`, and `timezone` are unavailable on Limrun iOS. On Android, `settings mobile-data on|off`, `settings locale <locale-id|reset>`, and `settings timezone <iana-zone|reset>` work as on a local device. Fold commands are unavailable on Limrun.

To drive Limrun only through MCP, see [Use a provider only through MCP](/docs/device-clouds#use-a-provider-only-through-mcp). For Limrun, `artifacts` lists the network capture file only when you connect with `--provider-network-logs`; otherwise there are no provider artifacts to fetch.

## Route hosts through the daemon host

Some backends accept requests only from an allowlisted network. Use `--provider-egress-hosts` to send the device's traffic for those hosts out through the machine that runs the agent-device daemon:

```bash
agent-device connect limrun --platform android \
  --provider-egress-hosts "api.example.com,*.internal.example.com"
agent-device open com.example.app
```

- Only the listed hosts are routed. Other traffic uses the device's own network.
- Traffic exits from the machine running the daemon, so servers see that machine's public IP. That machine must stay connected while the session runs.
- Traffic is not inspected and no HAR file is written, so certificate-pinned hosts and hosts that speak only HTTP/1.1 connect. `artifacts` has no provider artifacts for the route, and `network dump` reads the session app log.
- Apps that resolve names over DNS-over-HTTPS bypass the route.
- The list takes exact hosts, wildcards such as `*.example.com`, and `localhost:<port>` routes. It can name at most 64 domains. An empty entry or a 65th domain is refused with `INVALID_ARGS`.
- You can't combine `--provider-egress-hosts` with `--provider-network-logs`, because an instance has one destination tunnel. To inspect the same hosts, use `--provider-network-logs --provider-network-hosts <hosts>` instead.

If the route can't open, the first device command fails with reason `limrun_egress_route_failed`, or `limrun_egress_invalid_hosts` for an entry the tunnel does not accept, and its lease is released.

## Capture session network traffic

Use `--provider-network-logs` when you debug an app's network requests on a remote Limrun device. The device's traffic is captured while the session runs. `agent-device artifacts` and `close` write it as a HAR 1.2 file and print its path, and `network dump` reads it while the capture runs.

While the capture runs, `network dump` lists the latest captured requests, newest first. It redacts the credentials that it recognizes by field name or format, so it can miss a secret that neither one shows. It hides the user info and the whole query of each request URL, whatever its scheme. In headers, bodies, and errors, it hides the query of a URL up to the next space. It cuts each field to 2048 characters. Outside valid JSON, it also hides what follows a secret field such as `password`: the rest of the line, or the rest of the text when the name or the value is quoted. The headers of one request or response share one 2048-character budget, and a header that does not fit is left out. It does not read the app log, so requests to hosts outside `--provider-network-hosts` are missing. Without the capture, `network dump` reads the session app log.

Before you turn it on, know what the capture changes:

- Captured traffic leaves through the machine that runs agent-device, not the device's own network. Servers see that machine's public IP. On CI, the traffic leaves from the CI runner.
- The HAR on the daemon host holds raw requests and responses, including headers, cookies, tokens, and bodies. Treat it as a secret. Keep it out of logs, bug reports, and build artifacts that others can read.
- Some hosts can't be captured: certificate-pinned hosts refuse the connection, apps that resolve names over DNS-over-HTTPS bypass the capture, and HTTPS hosts that don't support HTTP/2 fail to connect.
- Each body is cut to 64 KiB, and the HAR keeps the latest 500 requests.

Pass your app's API hosts with `--provider-network-hosts`, then open the app after you connect:

```bash
export AGENT_DEVICE_SESSION=checkout-ios
agent-device connect limrun --platform ios --provider-network-logs \
  --provider-network-hosts "api.example.com,*.cdn.example.com,localhost:8081"
agent-device open com.example.app
agent-device artifacts      # writes the HAR and prints its path
jq -r '.log.entries[] | "\(.response.status) \(.request.method) \(.request.url)"' <har-path>
agent-device close          # writes the HAR again and prints its path
agent-device disconnect
```

`--provider-network-hosts` takes exact hosts, wildcards such as `*.example.com`, and `localhost:<port>` routes. Keep `localhost:8081`, or your Metro port, in the list when the app loads its bundle from a local Metro server. Without `--provider-network-hosts`, the capture covers every `.com`, `.org`, `.app`, `.net`, `.io`, and `.dev` host plus `localhost:8081`. System traffic then fills most of the file.

The file is `<state-dir>/network-har/<lease-id>.har`, and only your user can read it. It stays until you delete it.

A remote or proxy client can't open that path, so once `close` has released the instance, it also prepares a redacted copy named `network.har` and prints its download `id`. After `close`, `agent-device artifacts` on the same connection shows the id again. Download the copy with `GET /artifacts/<id>` and the same authentication as your other requests, as [the proxy guide](/docs/remote-proxy) describes. Send the lease ID in the `x-agent-device-lease-id` header and the tenant in the `x-agent-device-tenant` header. The lease ID is the file name in the printed path, without `.har`. `agent-device connection status` prints the tenant. If the daemon has an auth hook, the hook sets the tenant. By default, the copy is removed after the first complete download, or after 15 minutes. While the session is open there is no download; use `network dump` instead.

The copy shows what `network dump --include all` shows, so it hides the same credentials and can miss a secret too. It keeps the first 8,192 characters of each body and at most that much of each side's headers. It leaves out cookies and query parameters, and replaces a base64 body with its size. If the copy can't be prepared, `close` still succeeds, prints no `id`, and says why.

If the capture can't start, for example because a `--provider-network-hosts` entry is not a valid host, `artifacts` reports the network artifact as `unavailable` with the reason.

A request that can't reach its host appears in the HAR with status `0`. When the capture has failures, `artifacts` and `close` print a summary after the HAR path:

```text
Network capture failures: 2; last request-failed api.example.com:443; last dial failure dns_not_found
```

The count includes these kinds: `request-failed` (the host didn't resolve, refused, timed out, or failed TLS), `inspection-error` (usually a certificate-pinned host), and `inspection-gap` and `inspection-stream-error` (the HAR misses requests). `last dial failure` is Limrun's reason for the most recent failed connection. The HAR keeps the latest 500 requests, with each body cut to 64 KiB, so a capture can hold tens of MB in the daemon. When older requests left the HAR, the summary says how many, and the count doesn't include them. `artifacts --json` returns the same values in `data.cloudArtifacts[0].metadata.failures`.

Now and then, a request skips the capture: it is missing from the HAR and from the failure count. If a request you expect is missing, repeat it. If the HAR stays empty while the app makes requests, run `close` and `disconnect`, then connect again.

## Drive Limrun from a Node.js integration

The `agent-device/limrun` SDK subpath was removed in 0.22. A Node.js bridge, such as agent-device-cloud, drives Limrun through the typed client against the daemon that hosts the provider.

### Allocate an iOS instance

Start the daemon with `LIMRUN_API_KEY`. Allocate a lease and install an iOS simulator build before opening the app. If you attach to an instance that already has the app, skip installation.

```ts
import { createAgentDeviceClient, ensureDaemon } from 'agent-device';

await ensureDaemon();
const scope = {
  session: 'checkout-ios',
  tenant: 'limrun',
  runId: process.env.GITHUB_RUN_ID ?? 'local-run',
  leaseBackend: 'ios-instance',
  leaseProvider: 'limrun',
} as const;
const control = createAgentDeviceClient(scope);
const lease = await control.leases.allocate({ ...scope, platform: 'ios', retainOnClose: true });
try {
  const client = createAgentDeviceClient({
    ...scope,
    leaseId: lease.leaseId,
    sessionIsolation: 'tenant',
  });
  await client.apps.install({
    app: 'com.example.app',
    appPath: './build/Build/Products/Debug-iphonesimulator/Example.app',
    platform: 'ios',
  });
  await client.apps.open({ app: 'com.example.app', platform: 'ios' });
} finally {
  await control.leases.release({ ...scope, leaseId: lease.leaseId });
}
```

### Attach to a harness-owned instance

A provider that reaches a harness-owned instance allocates a Limrun lease in `acquire` and releases that same lease in `release`. Put the returned `lease.leaseId` on the client scope, and pass that same id to `leases.release`. Start the daemon with the instance URL and token (`LIM_IOS_INSTANCE_URL` and `LIM_IOS_INSTANCE_TOKEN`). `leases.allocate` attaches to that instance. `leases.release` returns `{ released, provider }`. Neither call creates or deletes the instance. Allocate with `retainOnClose: true` because the provider releases the lease itself: without it, a session `close` before `release` ends the lease and `leases.release` returns `released: false`. A retained lease still expires after its `ttlMs`, so keep heartbeating it between sessions. On iOS, a retained lease can reuse a healthy runner between sessions in the same daemon. Releasing the lease or stopping the daemon stops the runner. A new daemon cannot adopt it.

```ts
import { createAgentDeviceClient } from 'agent-device';

const scope = {
  tenant: 'limrun',
  runId: process.env.GITHUB_RUN_ID ?? 'local-run',
  leaseBackend: 'ios-instance',
  leaseProvider: 'limrun',
} as const;

const provider = {
  acquire: async (req: { slot: string }) => {
    const lease = await createAgentDeviceClient({ session: `lease-${req.slot}` }).leases.allocate({
      ...scope,
      platform: 'ios',
      retainOnClose: true,
    });
    return {
      id: lease.leaseId,
      client: { ...scope, leaseId: lease.leaseId, sessionIsolation: 'tenant' as const },
    };
  },
  release: async (lease: { id: string }) => {
    await createAgentDeviceClient({ session: `lease-${lease.id}` }).leases.release({ ...scope, leaseId: lease.id });
  },
};
```

After allocating a lease, use the client commands for that session. App inventory, foreground state, key input, log reads, recording, remote asset installation, and interaction all run through the same typed client methods as on a local device. The client does not expose raw Limrun clients.

## Record the screen

Use `record start video.mp4` and `record stop` in an open session. The recording runs on Limrun,
and `record stop` downloads the finished MP4. Each agent-device recording has its own Limrun
recording ID, so stopping it leaves other recordings on that instance running. Concurrent
recordings must use compatible encoder settings, including the same quality.

On an instance you attach to, agent-device also asks Limrun to keep the finished MP4 for 48
hours. The instance owner can list it with the Limrun API (`listRecordings`) during that time.
On an instance that agent-device creates, the recording is only downloaded to the local output
path, and the Limrun API does not list it.

`--quality medium|high` is supported. `--fps`, `--hide-touches`, and recording recovery after a
daemon restart are not supported. Every recording scope captures the whole device screen.

## Get artifacts and troubleshoot

For Limrun, `agent-device artifacts` lists only the `--provider-network-logs` HAR file. If a page hangs while the capture runs, read the failure summary that `artifacts` prints; see [Capture session network traffic](#capture-session-network-traffic). If `connect` fails, check `LIMRUN_API_KEY` and the optional `LIMRUN_REGION`. For an existing instance, check its URL and token variables, and that the instance is still running.
