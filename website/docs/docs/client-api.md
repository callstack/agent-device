---
title: Node.js API
---

This page is for developers who drive devices from their own Node.js code. Use `createAgentDeviceClient()` for typed, deterministic device automation instead of shelling out to the CLI.

Connect an agent through the [MCP server](/docs/agent-setup#mcp-server) or use the [Eve integration](/docs/eve). Building a bridge, remote daemon, or device-cloud backend that owns device access or command dispatch? See [Build an integration](/docs/build-an-integration).

## API reference

- `agent-device`
  - `createAgentDeviceClient(options?)`, `ensureDaemon(options?)`, `stopDaemon(connection, options?)`
  - `AppError`, `isAgentDeviceError(error)`, `normalizeAgentDeviceError(error)`
  - `formatPinnedRef(ref, generation)` pairs a plain capture ref with its `refsGeneration`.
  - types: `AgentDeviceClient`, `CaptureScreenshotResult`, `CaptureSnapshotResult`, `DaemonStopReport`, `DeviceBootOptions`, `LeaseAllocateOptions`, `LeaseScopedOptions`, `PressOptions`, `SnapshotNode`

## Basic usage

This example opens an app, takes a snapshot, interacts, handles typed errors, and always closes the session. Run it from [`examples/sdk/client-session.ts`](https://github.com/callstack/agent-device/blob/main/examples/sdk/client-session.ts).

```ts file="<root>/../examples/sdk/client-session.ts"
```

`client.devices.capabilities()` returns `{ device, availableCommands }`, using the same capability matrix as the CLI. Use it to check which command names the selected target supports.

`formatPinnedRef` requires a build containing the public formatter export; releases through **0.21.43 do not export it**. Check your installed package before adding the named import:

```sh
node --input-type=module -e "import * as sdk from 'agent-device'; console.log(typeof sdk.formatPinnedRef)"
```

The command must print `function`. Use `formatPinnedRef` from the same installed `agent-device` package as your client. It formats a capture's plain ref and generation for that version, so your integration does not construct the pin separator itself:

```ts
import { createAgentDeviceClient, formatPinnedRef } from 'agent-device';

const client = createAgentDeviceClient();
const snapshot = await client.capture.snapshot({ interactiveOnly: true });
const node = snapshot.nodes?.find((node) => node.label === 'Continue');
if (node?.ref && snapshot.refsGeneration !== undefined) {
  await client.interactions.press({ ref: formatPinnedRef(node.ref, snapshot.refsGeneration) });
}
```

A pin does not refresh a stale ref. A device action expires its frame, and a newer ref-issuing response replaces its generation. Use the latest response's refs and `refsGeneration`, or take a new snapshot. Without new refs, a second press from the original snapshot is refused with `ref_frame_expired`.

When the daemon can name the attached host device, `client.apps.open()` answers with it under `device`. Its `kind` (`simulator`, `emulator`, or `device`), `model` and `osVersion` are each optional and present only when the host or provider reported them, the same fields `client.sessions.list()` reports per session. A target that reports no OS leaves `osVersion` unset; nothing infers one.

For direct app launches on local or Limrun iOS simulators, `client.apps.open({ app, platform: 'ios', launchConsole: './artifacts/app.console.log' })` captures launch-time
stdout/stderr. The option mirrors `open --launch-console` and is not valid for URL opens, other provider-owned simulators, or non-simulator targets.

`client.sessions.stateDir()` mirrors `session state-dir` and returns the resolved daemon state directory without starting
or contacting the daemon. Pass `{ stateDir }` to resolve an explicit override the same way the CLI resolves `--state-dir`.

`client.sessions.artifacts({ provider, providerSessionId })` mirrors `artifacts --provider ... --provider-session ...` and returns provider-hosted `cloudArtifacts`.
Use it for BrowserStack, AWS Device Farm, or TestMu AI session videos/logs after a cloud session has stopped; `client.sessions.close()` returns the ID as `closed.provider?.providerSessionId`. Omit `providerSessionId` when an embedding host has registered a provider runtime that can infer the active lease. Limrun does not expose provider artifacts through this command.

```ts
const result = await client.sessions.artifacts({
  provider: 'aws-device-farm',
  providerSessionId: 'arn:aws:devicefarm:us-west-2:123:session/project/session/00000',
});

if ('cloudArtifacts' in result) {
  for (const artifact of result.cloudArtifacts) {
    console.log(artifact.kind, artifact.name, artifact.url);
  }
}
```

## Coordinate units

Android reports geometry in physical pixels by default. Set `coordinateUnit: 'dp'` on the client config, or on one call, to work in density-independent pixels instead. Check `coordinates.unit` before you use a result's geometry:

```ts
import { createAgentDeviceClient } from 'agent-device';

// Assumes a session is already open on the device, for example with client.apps.open().
const client = createAgentDeviceClient({ coordinateUnit: 'dp' });
const snapshot = await client.capture.snapshot();
if (snapshot.coordinates?.unit === 'dp') {
  await client.interactions.press({ x: 120, y: 340 }); // dp
}
await client.capture.snapshot({ coordinateUnit: 'native' }); // the native unit for this call
```

With `coordinateUnit: 'dp'`:

- Node rects, `viewport`, the keyboard `frame`, the points that press, find, swipe, gesture, and scroll report, audit finding rects, screenshot overlay `rect`s, and the geometry in error `details` are in dp. Values keep their fraction. An overlay's `overlayRect` and `center` stay in image pixels. An Android screenshot also reports `pixelDensity`, `logicalWidth`, and `logicalHeight`, except a `--scale`d capture, whose image is not at the display's pixels.
- On Android, the points, gesture deltas, fling `distance`, scroll `pixels`, and press `jitterPx` you send are dp, rounded to whole pixels, in a batch step too. They may carry a fraction, and a positive amount becomes at least one pixel. On every other platform, dp is the native unit, so the request goes as sent. Without `coordinateUnit: 'dp'`, nothing changes: fling `distance` and `jitterPx` must be whole numbers, and a native batch refuses a fractional amount before it sends any step. The `jitterPx` limit of 100 pixels applies after the conversion, so the dp limit is 100 divided by the density. A `.ad` script recorded in dp mode keeps physical pixels, and a replay or Maestro flow never inherits the unit.
- A command that carries screen geometry names its unit in `coordinates` once the request reached a device, and an error in `details.coordinates`: `{ unit: 'dp', pixelDensity }`; `{ unit: 'px' }`, physical pixels on an Android device with no density source, and the native pixels of the web, Linux, HarmonyOS, and Vega, where nothing is converted; or `{ unit: 'pt' }` on Apple targets. Other commands, and requests refused before a device was chosen, carry no label. Text in `message` and `warning` fields stays in the native unit.
- When no density is known for a request before dispatch, a dp request that sends points, deltas, distances, or pixel amounts is refused with `coordinate_unit_density_unknown` before anything reaches the device. Pass `coordinateDensity`, or send native pixels. A dp batch on a hosted device without `coordinateDensity` is refused this way before its first step runs. A read or a request with no geometry of its own still answers, in pixels labeled `px`.

Each request finds its own density, and nothing carries over to the next request:

- A request that captures, such as `snapshot`, `find`, a screenshot, or `--settle`, converts its result with the density its own capture measured. Another request never sees that density, even one that runs at the same time.
- Otherwise, the device answers one density read made for the request. A local device or a Limrun emulator answers through the running Android helper session, else `adb shell wm density`. A WebDriver device such as BrowserStack or TestMu AI answers UiAutomator2's `mobile: deviceInfo`. A request that sends coordinates makes this read before it dispatches.
- When neither answers, it uses the `coordinateDensity` you pass, the `pixelDensity` of an earlier `coordinates` label. A Revyl device has no density read, so its geometry is labeled `px` and a dp request that sends geometry needs `coordinateDensity`.

So a `fold`, a reboot, another emulator on the same serial, or a `wm density` change takes effect on the next request. A `coordinateDensity` you pass is used only when the device answers no read, and it stays as you sent it, so take it from a recent label. A daemon that supports dp advertises the `android-dp-coordinates` capability. The client refuses a dp request to a daemon that does not advertise it with `dp_coordinates_unsupported`, before anything is sent.

## Daemon lifecycle

Client calls attach to the local daemon for their state directory without starting, replacing or stopping it, including after a timeout. This includes `client.replay.run()` and `client.replay.test()`. Only CLI/MCP one-shot replay/test operations start and clean up a private daemon. A missing daemon reports `daemon-not-running`; an incompatible daemon reports `daemon-incompatible`.

To migrate from `daemonLifecycle: 'managed'`, remove that option and call `ensureDaemon({ stateDir })` with the same `stateDir` as the client before creating it, including clients used only for replay/test. The in-process `startAgentDevice()` SDK export was removed in 0.22. CLI and MCP commands continue to ensure the local daemon when needed.

The public SDK starts detached daemons. Embedded runtimes are created through an internal entry. `agent-device daemon stop --state-dir <path>` refuses a live embedded runtime with `daemon-owner-embedded`. If the recorded host lifetime has provably exited, it retires the abandoned registration. A record with live unrecognized ownership is also refused, with `daemon-owner-unrecognized`.

```ts
import { createAgentDeviceClient, ensureDaemon } from 'agent-device';

const stateDir = './.my-app/agent-device-state';

await ensureDaemon({
  stateDir,
  onStart: (reason, previous) => console.log(`started a daemon: ${reason}`, previous),
});
const client = createAgentDeviceClient({ stateDir });
```

`ensureDaemon()` starts a daemon when none runs. It replaces a daemon that does not match the client only if that daemon holds no work: no request in flight, no session, no repair session and no live lease. A resumable upload still streaming and a host human-control hold that names no lease are not counted, so a replacement can end them. Otherwise it fails and leaves the daemon alone. Two cases retire a daemon without that proof, because it cannot be asked: a registered daemon that answers nothing on any transport, and one that times out on the quiesce request and then fails repeated liveness probes. A daemon that accepted the quiesce request is never signaled while it drains: the call waits up to 60 s for it to exit and clear its registration. One still running after that fails repeated liveness probes and is force-retired when its process is provably a daemon. A daemon that still answers, or whose process cannot be proven to be a daemon, fails the call with `daemon-drain-timeout`; a force retirement that cannot be confirmed fails it with `daemon_retirement_unconfirmed`. It returns `{ stateDir, daemon, started }`; `daemon` holds the pid, version and code identity, and no credentials. `onStart` runs when the call started a daemon: `'incompatible'` when it replaced a daemon that agreed to leave, with that daemon as `previous`, and `'missing'` otherwise. A `'missing'` start that also has a `previous` replaced a registered daemon that answered nothing, or one that accepted the request to leave and was force-retired after outlasting its drain.

These failures carry a typed `error.details.reason`:

| Reason | Meaning |
| --- | --- |
| `daemon-not-running` | A client found no daemon to connect to. Call `ensureDaemon({ stateDir })` for the client's state directory. |
| `daemon-incompatible` | The running daemon does not match the client. `details.daemon` and `details.client` hold both identities. For a detached daemon, run `agent-device daemon stop --state-dir <path>`, then call `ensureDaemon({ stateDir })` for that directory. For live embedded ownership, ask the host operator to shut it down. A daemon from a release that predates quiescing cannot be asked to leave, so `ensureDaemon()` reports it the same way. |
| `daemon-busy` | `ensureDaemon()` found an incompatible daemon that still holds work. `details` counts `inFlightRequests`, `sessions`, `repairSessions` and `leases`. Wait for them to end and retry. |
| `daemon-drain-timeout` | A daemon accepted the request to leave but was still running 60 s later and could not be force-retired, either because it still answers or because its process cannot be proven to be a detached daemon. It was not signaled. Retry once it has exited, or stop it with `agent-device daemon stop --state-dir <path>`. |
| `daemon-owner-embedded` | A live host process owns the daemon on `stateDir`, so this client neither replaced it nor retired it, and signaled nothing. A daemon that matches the client is still usable. Ask the host operator to shut down the runtime, or choose another state directory for your detached daemon. |
| `daemon-owner-unrecognized` | The record on `stateDir` states an owner this version cannot read, so this client replaced nothing and signaled nothing. Update agent-device if the record comes from a newer build. Otherwise check what owns that process: a host that started it closes it with its own close, and otherwise remove `daemon.json` once that process is gone. |
| `daemon-launch-host-unapplied` | `ensureDaemon({ host })` found a daemon on `stateDir` that this call did not start, so the supplied environment was not applied. `details.daemon` names the daemon, which was left alone. Use a fresh state directory, stop the daemon and retry, or call `ensureDaemon()` without `host` to reuse it as it is. |
| `daemon-binding-mismatch` | A client pinned to one daemon instance reached another one instead. `details.mismatch` says which: `replaced`, `absent`, or `unaddressable`. Nothing was dispatched, started, or signaled. Take a fresh config from the host that owns the daemon, or start a host of your own. |

### Launch environment and local-only clients

By default `ensureDaemon()` and `createAgentDeviceClient()` read `process.env` and `process.cwd()`. Pass `host: { env, cwd }` to use another environment, for example provider credentials or a plugin home for one state directory, without changing your own process. Give the client the same host:

```ts
import { createAgentDeviceClient, ensureDaemon } from 'agent-device';

const {
  AGENT_DEVICE_DAEMON_BASE_URL,
  AGENT_DEVICE_DAEMON_AUTH_TOKEN,
  AGENT_DEVICE_DAEMON_TRANSPORT,
  AGENT_DEVICE_DAEMON_SERVER_MODE,
  ...env
} = process.env;
const stateDir = './.my-app/lease-1-state';
const host = {
  env: { ...env, PROVIDER_API_KEY: process.env.LEASE_1_API_KEY },
  cwd: process.cwd(),
};

await ensureDaemon({ stateDir, host });
const client = createAgentDeviceClient({ stateDir }, { host });
```

The environment applies only when the daemon starts. A running daemon keeps the environment it started with, so `ensureDaemon({ host })` must start the daemon it returns. If a daemon this call would reuse already runs on `stateDir`, it fails with `daemon-launch-host-unapplied` and leaves that daemon alone. An incompatible or unreachable daemon is replaced as usual, and the replacement starts with the host environment. Use a fresh state directory for each launch environment.

The client reads the remote daemon URL, auth token and transport from the host it is given. An explicit `stateDir` does not turn them off. Remove them from the host environment, as above, to keep a client local when your process environment names a remote daemon.

### Stopping a daemon you started

`stopDaemon(connection, { clean?, host?, signal? })` stops the detached daemon that `ensureDaemon()` returned, like `agent-device daemon stop --state-dir <path>`. `clean: true` also cleans up its retained runners, like `--clean`. It stops only that daemon, identified by pid and process start time. If another daemon now runs on `stateDir`, or none does, nothing is signaled and the result reports `mode: 'not-running'` with a warning and `cleanupConfidence: 'unknown'`. If the registered daemon has the same pid but no start time proves it is the same one, the call fails with `daemon-identity-unproven` and signals nothing.

`ensureDaemon()` can also return a compatible daemon that a host process embeds (`started: false`). `stopDaemon` refuses it with `daemon-owner-embedded`, and `clean: true` refuses it with `daemon-clean-not-detached`. Close an embedded daemon through the host that owns it.

The result is the same report `daemon stop --json` prints: `stopped`, `mode`, `cleanupConfidence`, the claim lists, `providerReleases`, `warnings` and `clean`. Treat a provider allocation as ended only when `providerReleases.released` lists it. A forced stop reports `providerReleases.status: 'unknown'`. A daemon that was not running reports empty lists, which prove nothing about an earlier allocation.

Pass `signal` to bound the wait, for example `AbortSignal.timeout(15_000)`. When it aborts, the call rejects with `request_canceled` and `details.outcome: 'unconfirmed'`. An abort before the stop is dispatched stops nothing. A stop that was already dispatched keeps running in your process, and nothing about the daemon's exit or its provider releases is known.

`ensureDaemon()` only ever manages the local daemon on `stateDir`. A client with `daemonBaseUrl` connects to the remote daemon and does not start or stop a local daemon.

## Device cloud sessions

You drive Limrun, BrowserStack, AWS Device Farm, and TestMu AI devices with the same typed client methods. Use the CLI `connect` flow to persist connection state locally. Pass provider settings in the client config when your Node.js integration already owns credentials and provider selectors.

```ts
import { createAgentDeviceClient, ensureDaemon } from 'agent-device';

await ensureDaemon();
const client = createAgentDeviceClient({
  session: 'checkout-android',
  leaseProvider: 'browserstack',
  providerOsVersion: '14.0',
  providerApp: 'bs://app-id',
  // Optional hosted device features, applied when the session is created.
  providerDeviceOrientation: 'portrait',
  providerTimezone: 'New_York',
});

// An open with an app returns its first interactive snapshot in `opened.snapshot`.
const opened = await client.apps.open({
  app: 'com.example.app',
  platform: 'android',
  device: 'Google Pixel 8',
});
console.log(opened.snapshot ?? opened.initialSnapshotError);
const closed = await client.sessions.close();
```

`apps.open` also returns a response-level `selection` record describing whether the target came
from an explicit selector, an existing session, one local booted/bootable candidate, the one booted
simulator with the app installed, the newest shut-down iPhone simulator that an iOS open booted
(`newest-bootable-local`), or one provider-owned candidate. Ambiguous requests fail with
structured retry selectors instead of silently retargeting.

`devices.boot` returns the same `selection` record. When a boot names no device and several
equally preferred local devices match, all shut down, pass `pick: 'newest'` to boot one instead of
failing: `selection.reason` is then `newest-bootable-local`, and the result names the device.

```ts
const booted = await client.devices.boot({ platform: 'ios', pick: 'newest' });
```

To fetch provider-hosted video and log URLs after close, pass `closed.provider?.providerSessionId` to [`client.sessions.artifacts()`](#basic-usage). See the [BrowserStack](/docs/browserstack), [AWS Device Farm](/docs/aws-device-farm), [TestMu AI](/docs/testmu), and [Limrun](/docs/limrun) guides for provider-specific setup.

## Web sessions

Pass `platform: 'web'` to drive a browser session with the same command methods. Web automation
requires Node 24+. Run `agent-device plugins add @agent-device/web`, then run `agent-device web setup`
in the same state directory the client uses. Run `agent-device web doctor` to check
backend health. In attach-only mode, it checks the backend executable and that
`AGENT_BROWSER_CDP` is set.

```ts
await client.apps.open({ url: 'https://example.com', platform: 'web' });
await client.capture.snapshot({ platform: 'web', interactiveOnly: true });
await client.interactions.fill({ platform: 'web', ref: '@e12', text: 'test@example.com' });
await client.command.wait({ platform: 'web', text: 'Welcome' });
await client.observability.network({ platform: 'web', include: 'headers' });
await client.observability.audio({
  platform: 'web',
  action: 'probe',
  probeAction: 'start',
  durationMs: 10_000,
  bucketMs: 1_000,
});
await client.sessions.close();
```

MCP tools use the same command contracts, so they can also target `platform: 'web'` after setup;
setup and doctor stay CLI-only. Web network inspection returns the standard network result shape
without request or response bodies.


## Command methods

Use `client.command.<method>()` for command-level device actions. These calls go through the same daemon transport as the higher-level client methods, so they carry session metadata and tenant/run/lease fields, return normalized daemon errors, and handle remote artifacts.

Results are daemon-shaped objects with typed known fields and follow the CLI's command semantics.

A failed interaction rejects with the same error the CLI prints. Read `error.details.dispatched` before you retry; [Retry after a failed command](/docs/commands#retry-after-a-failed-command) explains the values.

Every client call that dispatches to the daemon accepts `signal?: AbortSignal` to cancel that one call:

```ts
const controller = new AbortController();
await client.interactions.press({ ref: '@e12', signal: controller.signal });
```

With the built-in transport, a signal that is already aborted rejects the call without sending anything (`error.details.dispatched: 'no'`). Aborting while the request is in flight closes that request's connection, the daemon marks the request canceled, and the promise rejects with the typed canceled-request error (`error.details.reason: 'request_canceled'`, `error.details.dispatched: 'unknown'`). A custom transport receives the signal on its context and may cancel differently. The daemon and the session stay alive for other requests. On iOS, a command that already reached the device keeps running there, so the daemon holds the session while the device reports it running. Your promise still rejects at once. The hold ends when the device reports the command finished, when the command's own timeout runs out, or when the device cannot confirm the command (it never received it, or the status check fails). Only in the first case is the canceled work known to be over before the session's next request starts. An abort is not a timeout: it never triggers the runner cleanup or daemon reset that a timeout does. Cancellation covers only the daemon request, so a response-artifact download already underway is not stopped.

```ts
await client.command.wait({
  text: 'Continue',
  timeoutMs: 5_000,
});

await client.command.keyboard({
  action: 'dismiss',
});

await client.command.clipboard({
  action: 'write',
  text: 'hello from Node',
});

await client.command.voiceover();

await client.command.back({
  mode: 'system',
});

await client.command.tvRemote({
  platform: 'android',
  target: 'tv',
  button: 'volume-down',
});

await client.command.tvRemote({
  platform: 'ios',
  target: 'tv',
  button: 'select',
});

await client.command.tvRemote({
  platform: 'vega',
  target: 'tv',
  serial: 'VirtualDevice',
  button: 'select',
  durationMs: 900,
});

await client.command.appSwitcher();
await client.command.actionButton();
await client.command.shake();
await client.command.hardwareButton({ button: 'volume-up' });
await client.command.hardwareButton({ button: 'volume-down' });
await client.command.hardwareButton({ button: 'power', platform: 'android' });
await client.command.lockScreen({ action: 'lock' });
await client.command.lockScreen({ action: 'unlock' });
const { state } = await client.command.lockScreen({ action: 'status' });
await client.command.fold({ pose: 'open' });
await client.command.telephony({ action: 'call', number: '5551234' });
await client.command.telephony({ action: 'sms', number: '5551234', text: 'Your code is 1234' });
const { fileName } = await client.command.media({ action: 'add', path: './receipt.jpg' });
await client.command.fold({
  keyframes: [
    { atMs: 0, angle: 0 },
    { atMs: 1667, angle: 160 },
    { atMs: 3333, angle: 100 },
    { atMs: 5000, angle: 180 },
  ],
});
```

`voiceover` requires an open app session on iOS or iPadOS 27 or later and an Apple runner built with Swift 6.4 or later. The result includes `enabled` and optional `speech`. See [VoiceOver](/docs/commands#voiceover).

`fold` accepts either `pose` or `keyframes`. Keyframes use linear interpolation at roughly 60 updates per second; repeat an angle to hold it. Timestamps must start at zero and increase strictly, with 2–64 frames and a final timestamp no greater than 60,000ms. Angles must be finite and between 0° and 180°. The final timestamp bounds motion, excluding helper preparation and final hinge verification. A custom final angle is verified within 0.5°; interior angles must also settle. Cancellation stops the motion at its current angle. Re-snapshot afterwards, including after interrupted motion. Android emulators accept `pose` only.

`hardwareButton` presses one phone hardware key once: `button` is `'volume-up'`, `'volume-down'`, `'power'`, `'mute'`, `'sleep'`, `'wake'`, `'media-play-pause'`, `'media-next'`, `'media-previous'`, `'media-rewind'`, or `'media-fast-forward'`. It takes no hold duration and activates no app; the result reports the dispatched press, not the OS reaction. Android presses all eleven on phones and tablets; a physical iPhone or iPad presses volume only; iOS Simulators, Android TV, and tvOS refuse (use `tvRemote` on TV targets). `sleep` and `wake` are the explicit Android events that turn the screen off or on; `power` toggles it.

`lockScreen` shows the lock screen (`action: 'lock'`) or dismisses it back to the app that was in front (`action: 'unlock'`), and resolves with `{ action: 'lock-screen', state: 'locked' | 'unlocked', message }` once the device reports that state. `lock` leaves a locked screen alone, and no app is activated. `action: 'status'` resolves with the same shape and changes nothing: `state` is the lock state the device reports. Android phones and tablets and iPhone and iPad simulators support it. `unlock` never enters a credential: a PIN, pattern, password, or passcode lock fails with `UNSUPPORTED_OPERATION` and `details.reason: 'lock-screen-secure'`.

`press`, `click`, and `longpress` do not wait for a missing target to appear. When a screen is still loading, wait for its landmark before interacting:

```ts
await client.command.wait({ text: 'Continue', timeoutMs: 5_000 });
await client.interactions.press({ selector: 'label="Continue"' });
```

If the wait times out, check the selector and app state with a fresh snapshot. A covered, off-screen, or ambiguous target still fails the interaction.

On mobile, a scroll or swipe makes two checks: a directional `scroll` captures the screen again to report `movement`, and the first capture after `scroll`, `swipe`, or `swipeGesture` waits for two reads to agree. A `scroll` with `until`, or with direction `top` or `bottom`, that reports `passes: 0` sent no gesture and adds no wait of its own; a wait owed by an earlier gesture still applies. Code that verifies the screen by polling it can skip both with `postGestureStabilization: false`. The next read can then return a tree the gesture is still moving, so poll until the state you expect appears. See [Scroll](/docs/commands#scroll) for what the option changes and where else it can be set.

```ts
await client.interactions.scroll({ direction: 'down', postGestureStabilization: false });
await client.command.wait({ text: 'Order total', timeoutMs: 5_000 });
```

`tvRemote` is TV-only. Android TV accepts the navigation buttons, named volume, power, media, channel, and color keys, and `android-keycode:N`. tvOS accepts only `up`, `down`, `left`, `right`, `select`, `menu`, `home`, and `back`, and Vega OS accepts those and `channel-up` and `channel-down`; other buttons fail with `UNSUPPORTED_OPERATION`. Phones and WebDriver sessions are unsupported. See [TV targets](/docs/commands#tv-targets) for the full button list and hold behavior.

Vega OS client support covers the VVD and Vega OS TV hardware in developer mode: device discovery, app open/close, `back`, `home`, `tvRemote`, `snapshot`, `tap`, `fill`, `type`, and keyboard dismissal. Selector-based interactions work, because `find`, `get`, `is`, and `wait` resolve against the same `snapshot` tree. `snapshot`, `tap`, `fill`, `type`, and keyboard dismissal need `vda` from the Vega SDK to reach the device. Without it they refuse with a typed `vega-vda-*` reason, while app open/close, `back`, `home`, and `tvRemote` fall back to the Vega CLI. Run `agent-device plugins add @agent-device/vega` in the same state directory the client uses. Screenshot, scroll and gestures, long press, focus-by-point, other capture, install, logging, and performance methods report unsupported for Vega targets. Fire TV devices that run Fire OS use the Android client methods as Android TV devices.

Supported command methods:

- `wait`
- `alert`
- `appState`
- `back`
- `home`
- `orientation`
- `appSwitcher`
- `actionButton`
- `shake`
- `hardwareButton`
- `lockScreen`
- `fold`
- `telephony`
- `media`
- `keyboard`
- `clipboard`
- `voiceover`
- `tvRemote`
- `reactNative`
- `doctor`
- `prepare`
- `viewport`

`rotate()` is a deprecated alias for `orientation()`; use `orientation()`.

Domain client methods:

- `client.devices.list()`, `capabilities()`, `boot()`, `shutdown()`
- `client.sessions.list()`, `stateDir()`, `close()`, `saveScript()`, `artifacts()`. `client.sessions.list()` without a configured `leaseId` omits leased sessions.
- `client.apps.install()`, `reinstall()`, `uninstall()`, `installFromSource()`, `list()`, `open()`, `close()`, `push()`, `triggerEvent()`
- `client.materializations.release()`
- `client.leases.allocate()`, `heartbeat()`, `release()`. A client on a lease from a lease provider must name its session, or the daemon refuses it with reason `REMOTE_SESSION_REQUIRED`. Every command on a leased session must send that lease's `leaseId`, or the daemon refuses it with `UNAUTHORIZED` and reason `LEASE_SESSION_MISMATCH`. Pass `retainOnClose: true` to `allocate()` when you release the lease yourself; session `close` then leaves it active until `release()`, expiry, or graceful daemon shutdown. The returned lease has `retainOnClose: true` only when the daemon honored it. Keep heartbeating a retained lease between sessions: it expires after its `ttlMs` like any other lease. The lease of a booked device that is kept while idle ends at the returned `expiresAt` instead: heartbeats do not move that end, and `release()` ends it earlier. On iOS simulators, a healthy idle XCTest runner can stay available between those sessions. Releasing or expiring the lease stops its runner unless a session outside the lease has taken over the device. Pass `leaseId` (32 to 128 random hex characters; a shorter id fails with reason `LEASE_ID_TOO_SHORT`) to `allocate()` to name a new lease with an id the daemon has never issued, or to get back your live lease with that id when you retry with the same tenant, run, client, lease backend, and provider (and no device, or the leased one). An allocate that repeats those labels without the id of a live lease is refused with `DEVICE_IN_USE` and reason `DEVICE_LEASE_BUSY`, so always use the `leaseId` the reply carries; an older daemon ignores an id it is asked to name and answers that label-only repeat with the run's lease. `allocate()` also tells you which of those you got, on the returned lease's `created`: `true` when your request created that lease, `false` when it was already there, and omitted on `heartbeat()` or when an older daemon does not support ownership evidence. The CLI releases an allocate response it discards before recording (a spec refusal, identity refusal, or keyless replacement), unless `created` is `false`. After binding, rollback on a later preparation failure requires `created:true`. Against an older daemon that omits `created`, refused or replaced leases are released, but a bound, unrecorded lease remains until expiry if preparation fails. `allocate()` with a `leaseProvider` the daemon has no runtime for fails with `UNSUPPORTED_OPERATION`, reason `provider-not-registered`, and `details.registeredProviders`; no lease is recorded. Leases with no provider, `proxy`, or `cloud` need no runtime.
- `client.metro.prepare()`, `reload()`
- `client.capture.snapshot()`, `screenshot()`, `diff()`
- `client.interactions.gesture()`, `click()`, `press()`, `longPress()`, `swipe()`, `pan()`, `drag()`, `fling()`, `swipeGesture()`, `focus()`, `type()`, `fill()`, `scroll()`, `pinch()`, `rotateGesture()`, `transformGesture()`, `tapGesture()`, `get()`, `is()`, `find()`
- `client.replay.run()` and `client.replay.test()`
- `client.batch.run()`
- `client.observability.perf(options)`, `logs()`, `events()`, `network()`, and `audio()`
- `client.debug.symbols()`
- `client.recording.record()` and `client.recording.trace()`
- `client.settings.update()`

`client.apps.uninstall({ app })` returns `wasInstalled: false` when the specified package name or bundle ID is absent. An unknown display name can still fail with `APP_NOT_INSTALLED`. Check `wasInstalled` before reading `appId`, which identifies the app that was removed.

`client.interactions.scroll()` reports the resolved `direction`. Edge and selector scrolls report the number of `passes`. A directional scroll can also report `movement`.

Use `client.interactions.gesture()` with a `kind` and the corresponding [gesture inputs](/docs/commands#pointer-and-gestures):

```ts
await client.interactions.gesture({ kind: 'pan', origin: { x: 100, y: 200 }, delta: { x: 40, y: -20 } });
```

A `path` gesture moves one contact through timed samples, so it can reverse, pause, or curve. It works where `drag` works, such as Android touch devices and iOS/iPadOS:

```ts
await client.interactions.gesture({
  kind: 'path',
  durationMs: 1000,
  samples: [
    { offsetMs: 0, point: { x: 100, y: 160 } },
    { offsetMs: 400, point: { x: 100, y: 300 } },
    { offsetMs: 800, point: { x: 100, y: 160 } },
    { offsetMs: 1000, point: { x: 100, y: 160 } },
  ],
});
```

If the daemon returns a missing or non-object lease, or a lease without a non-empty string for `leaseId`, `tenantId`, `runId`, or `backend`, `client.leases.allocate()` and `client.leases.heartbeat()` reject with `COMMAND_FAILED` and `details.reason: "INVALID_LEASE_RESPONSE"`.
The original daemon response is available in `error.details.response`.

`client.devices.list()` returns `AgentDeviceDevice` entries. Their optional `model` and `osVersion` fields describe the hardware and OS when discovery reports them; see [Device discovery](/docs/commands#device-discovery) for the sources.

`client.capture.snapshot()` carries an optional `viewport: { width, height }` beside `nodes`: the box those rects are measured in, in the same coordinate space and orientation. Scale and clip against it instead of inferring the screen from the largest rect. When no box was measured, the field is absent rather than zero; see [Coordinates and viewport](/docs/snapshots#coordinates-and-viewport) for what each producer answers with.

With `observeOnly: true`, Android ADB returns geometry without refs or `refsGeneration`, preserves
the session baseline and existing refs, and publishes no session. Select the device by serial or
name its open session, using the same daemon to share the helper. On local iOS/iPadOS,
`observeOnly` still issues refs and refuses activation or foreground repair.
See [Observe-only snapshots](/docs/snapshots#android-observe-only-snapshots).

It also carries an optional `presentedSurface: 'presented' | 'absent' | 'unknown'` on iOS captures: whether the capture saw a modal presentation over your app's content. `'absent'` is a reading that was earned, so it is safe to act on; `'unknown'` says the capture could not tell and is not `'absent'`. The field is absent on other platforms. See [Presented surface](/docs/snapshots#presented-surface).

`client.observability.events({ cursor, limit })` reads paged JSON events for an active session. Each page returns `endCursor`, the absolute index after the last line it covered; `nextCursor` is present only when more lines follow. Pass `endCursor` from the previous page to continue reading. It counts lines that could not be parsed as events, so use the returned value directly. Start with a fresh cursor after you close and reopen the session. Cursors within the retained window survive file rotation. If a cursor expires, the call rejects with `COMMAND_FAILED` and `details.reason: "EVENT_LOG_CURSOR_EXPIRED"`. Resume from `details.earliestCursor`.
The timeline leaves out user-entered content such as typed text, selector values, and payloads; see [Sessions](/docs/sessions#find-a-sessions-logs-and-artifacts) for what it keeps.

`client.observability.logs({ action: 'read', cursor, limit })` returns a typed `LogsReadResult` with paged `AppLogEntry` records (`entries`, `endCursor`, optional `nextCursor`, `active`, `state`, `backend`, `limit`, `cursor`), so a client on another machine than the daemon can read the session app log. App logs are scoped to each session lifetime. `logs({ action: 'start' })`, `'clear'`, and `'mark'` return typed results with an optional `cursor`, the position a read resumes from to see only later lines; it is absent when the log file cannot be read. `LogsReadResult`, `LogsStartResult`, `LogsClearResult`, `LogsMarkResult`, `AppLogEntry`, `AppLogEntryLevel`, and `AppLogState` are exported from `agent-device` and `agent-device/contracts`. See [Read app logs through the daemon](/docs/debugging-profiling#read-app-logs-through-the-daemon) for the entry fields and the expired-cursor error.

`client.observability.audio()` mirrors `audio probe start|status|stop`. Use it to collect compact RMS/peak dBFS buckets while other session actions continue:

```ts
await client.observability.audio({
  platform: 'web',
  action: 'probe',
  probeAction: 'start',
  durationMs: 10_000,
  bucketMs: 1_000,
});
await client.interactions.click({ platform: 'web', ref: '@e4' });
const audio = await client.observability.audio({
  platform: 'web',
  action: 'probe',
  probeAction: 'status',
});
await client.observability.audio({ platform: 'web', action: 'probe', probeAction: 'stop' });
```

Pass `platform: 'web'`, `'macos'`, `'ios'` (simulators), or `'android'` (emulators on macOS hosts). Every host-capture platform needs the `@agent-device/macos` plugin on the daemon's host, because the sampler lives there. See [Audio probes](/docs/debugging-profiling#audio-probes) for what each platform samples, permissions, and unsupported targets.

`client.observability.perf()` requires an options object with an explicit `area`; a call without one fails with an error that names the replacement. The option shapes mirror the `perf` CLI forms:

- Frame health: `{ area: 'frames' }`
- Memory: `{ area: 'memory', action: 'sample' }`, or `{ area: 'memory', action: 'snapshot', kind: 'android-hprof' | 'memgraph' | 'memory-report', out }` to write an artifact to disk. `memory-report` is the Limrun iOS kind; Limrun iOS has no `memgraph`
- CPU profile: `{ area: 'cpu', subject: 'profile', action: 'start' | 'stop' | 'report', kind: 'xctrace' | 'simpleperf', out }`
- Trace: `{ area: 'trace', action: 'start' | 'stop', kind: 'perfetto' | 'xctrace', out }`

To start an xctrace capture, also pass a `template` such as `'Time Profiler'` or `'Animation Hitches'`.

On Android, each successful `perf({ area: 'frames' })` read and each `open` of an app resets the frame window, so call it, perform a transition or gesture, then call it again to inspect that window. See [Performance snapshots](/docs/debugging-profiling#performance-snapshots) for result fields and platform support.

`client.recording.record({ action: 'start', path, quality: 'medium' })` starts a recording with medium output quality.

`client.capture.screenshot({ path, scale: 0.3 })` captures a screenshot at 30% of its original width and height. `scale` accepts `0.01` through `1`.

`client.batch.run({ steps })` accepts structured steps:
`{ command: 'open', input: { app: 'settings' } }`. Step `input` uses the same fields as the
matching client command. Daemon-shaped `positionals`/`flags` steps are internal to the daemon and not
part of the client API. See [Batching](/docs/batching) for request limits and failure behavior.

## Android `installFromSource()`

```ts
import { createAgentDeviceClient } from 'agent-device';

const androidClient = createAgentDeviceClient({ session: 'qa-android' });

const installed = await androidClient.apps.installFromSource({
  platform: 'android',
  retainPaths: true,
  retentionMs: 60_000,
  source: { kind: 'url', url: 'https://example.com/app.apk' },
});

await androidClient.apps.open({
  platform: 'android',
  app: installed.launchTarget,
});

console.log(installed.packageName, installed.launchTarget);

if (installed.materializationId) {
  await androidClient.materializations.release({
    materializationId: installed.materializationId,
  });
}

await androidClient.sessions.close();
```

On Android, a successful `installFromSource()` response includes the identity you need to relaunch the app:

- `packageName`
- `launchTarget`

If the daemon cannot determine the installed app's identity, the request fails instead of returning an empty success payload.

## URL source rules

`installFromSource()` limits URL sources:

- Private and loopback hosts are blocked by default.
- URL sources from any public host may point directly to an installable, including a bare iOS `.ipa`, or to a `.zip`, `.tar`, `.tar.gz`, or `.tgz` archive containing exactly one.
- For existing reachable artifact URLs, use `source: { kind: 'url', url: ... }`.
- For local artifacts, use `source: { kind: 'path', path: ... }` or the CLI `install`/`reinstall` commands.
- For a GitHub Actions artifact, pass its signed download URL as a `url` source. See [Install a GitHub Actions artifact](/docs/commands#install-a-github-actions-artifact).

Android `.apk` and `.aab` URL sources resolve package identity from the downloaded install artifact. Archive URLs may contain one installable `.apk`, `.aab`, `.ipa`, or iOS `.app`, including inside nested archives.
