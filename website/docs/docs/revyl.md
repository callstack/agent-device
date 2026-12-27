---
title: Revyl
description: Drive Revyl cloud iOS simulators and Android emulators with agent-device.
---

Use [Revyl](https://revyl.com) to run agent-device on hosted iOS simulators and Android emulators.
You need the `@agent-device/revyl` plugin. To rent devices on your own Revyl account with
`connect revyl`, you also need a Revyl API key. A person creates one in Revyl at
[Settings > API keys](https://app.revyl.ai/settings/api-keys), after signing in or signing up. To book a
Revyl device without a key, see
[Book a Revyl device through DeviceRouter](#book-a-revyl-device-through-devicerouter).

Revyl is not a WebDriver grid. agent-device rents a device from Revyl's execution API and drives it
through the same device-proxy actions Revyl's own clients use, so there is no Appium session, no
`lt:options` capability set, and no Appium log to read afterwards.

## Install the plugin

```bash
agent-device plugins add @agent-device/revyl
```

The plugin is an optional npm package installed under `AGENT_DEVICE_HOME`. After you add or update
it, close open sessions and run `agent-device daemon stop` with the state directory you use; the
next device command loads the plugin.

## Set credentials and connect

```bash
export REVYL_API_KEY=...
export AGENT_DEVICE_SESSION=checkout-ios
agent-device connect revyl --platform ios
```

`connect` authenticates against the Revyl backend with one cheap request and saves the profile. It
does not rent a device: Revyl picks and boots a device when the first device command allocates the
lease, usually `open`. `--device` and `--provider-os-version` are optional; without them Revyl picks
from its own pool and reports a device agent-device then uses. A model or OS version Revyl has no
device for is reported when the session starts, not by `connect`.

To start faster, leave `--device` and `--provider-os-version` unset, so Revyl can pick a simulator
that is already running. A session can take longer to start when Revyl also installs the app on the
device. Start the session early and keep it open between steps. To relaunch the app, run `open` again on
the same session instead of `disconnect` and `connect`.

Without `--provider-app`, the device starts with no app. Run `install` to put a local build on it:

```bash
agent-device install com.example.app ./build/Example.app
```

`install` uploads the build to the session's storage, and Revyl installs it from there. For iOS, pass
a simulator `.app` directory, or a `.zip`, `.tar.gz`, or `.tgz` of one. A device `.ipa` does not run on
a simulator. For Android, pass the `.apk`.

The build goes only to the HTTPS upload URL that Revyl returns for the job, and only when that URL
resolves to a public address. Uploads refuse redirects and private network destinations.

`install-from-source` takes a build from a URL or a CI artifact instead. agent-device downloads it,
reads the app's identifier from it, and installs it the same way:

```bash
agent-device install-from-source https://builds.example.com/app-debug.apk --platform android
```

`reinstall` refuses. Revyl cannot uninstall an app, and installing over one keeps its data, so it
cannot give you the clean app `reinstall` promises. Run `install` to update the build in place, or
start a new session for a clean app.

`--provider-app` installs a hosted build when the device starts instead. It must be a public HTTPS URL
that Revyl can download: the zipped `.app` for iOS, or the `.apk` for Android.

`open` takes the app's installed bundle identifier or package name, not the file name in that URL.
Run these commands in the same shell, so they use the `AGENT_DEVICE_SESSION` you exported:

```bash
agent-device open com.example.app
# Prints the first interactive snapshot; refs vary.
agent-device click 'label="Continue"'
agent-device close
agent-device disconnect
```

With a direct Revyl profile, the CLI refuses `clipboard`, `open --launch-args` and iOS `back`
before it rents a device. It also checks the requested command options. For example, it refuses
`snapshot --actions`, `orientation auto`, `settings wifi off`, multi-touch gestures, Android
`boot --headless` and `open --bundle-url` before rental. For `batch`, this check applies to the first step.

Revyl uses its own screenshot endpoint. Before rental, the CLI refuses `screenshot --capture-backend runner`
and `--screen-mask black` on both `screenshot` and live `diff screenshot` captures.

On iOS, `open <app> <url>` and `open <app> --launch-url <url>` launch the app before sending the URL.
The result warns that launching an already running app can restart it.

Revyl cannot identify the foreground app. Standalone snapshots and the snapshot inside `open`
omit `appName` and `appBundleId`. With `open <url>`, the result and startup metrics also omit
`appBundleId`. The Node client leaves `appId` unset. The session keeps the previous app for `close`.

`close` ends the app on the device. `disconnect`, and any daemon shutdown, ends the Revyl session, so
the device is returned. While the session is connected, the plugin tells Revyl it is still in use
once a minute, so a pause between commands does not end it. If the process exits without
disconnecting, Revyl releases the session after five idle minutes.

## Watch the session

For a session that `connect revyl` rents, `artifacts` names the session's Revyl page while the
session runs and after `close`. A session attached through DeviceRouter has no link:

```bash
agent-device artifacts --json
```

The page shows the device live while the session runs, then the session's recording and steps. It
opens for a signed-in member of the Revyl organization that the API key belongs to. `close` reports
the same link as `viewerUrl`. Revyl links sessions only on its public backend, so a backend whose
origin is not `https://backend.revyl.ai` gets no link. After `close`, `artifacts` finds the page only
while the same daemon runs and the lease is among its last 64; the link never changes, so keep the
`viewerUrl` that `close` reports.

## What works on a Revyl session

A Revyl session runs the commands that reach a device through Revyl's device actions:

- `snapshot` and `screenshot`. iOS reads the simulator's accessibility tree and Android reads its
  uiautomator dump, so `snapshot -i`, `--json`, and label and selector targeting work the same way they
  do on a local device.
- `click`, `press`, `double tap`, `longpress`, and `fill` by point or by snapshot reference, and
  `scroll` by direction. `scroll` sends one drag of the planned finger path, so `--pixels` and
  `--amount` mean the same distance they mean on a local device. `scroll --duration-ms` sets how long
  the drag takes, from 1 to 10000 ms, when Revyl's worker supports it. An older worker picks the
  speed itself, so there the flag refuses rather than running the drag at a speed nobody chose.
  `fill --delay-ms` is paced by typing one character per pause.
- `swipe`, `gesture swipe left|right|left-edge|right-edge`, `gesture fling`, and one-finger
  `gesture pan` without `--hold-ms`. Each gesture sends one drag from its start to its end that
  takes the gesture's duration, so a fling moves as fast as it does on a local device. A swipe
  with `--count` sends one such drag per repetition, in the direction `--pattern` gives it. This
  needs a worker that supports setting the drag duration; on an older worker these gestures refuse
  rather than run at a speed Revyl picks.
- `install` of a local build, `install-from-source` from a URL or CI artifact, `open` with the app's
  bundle identifier or package name, `open` with a deep link or URL, and `close` for the app the
  session opened.
  `open <app> <url>` and `open <app> --launch-url <url>` launch the app, then open the URL. When
  this session already launched the app and has not closed it, `open <app> <url>` sends only the
  URL. Otherwise Revyl may restart a running iOS app when it is launched; to open a link without
  that risk, run `open <url>`, which sends only the URL. With `--relaunch`, the app is ended
  first.
  Revyl does not report which app is in front, so the `appBundleId` in a `snapshot` result is the
  app this session opened, not evidence that it is on screen. Read the tree to confirm.
- `home`, and `back` on Android. iOS has no system back button; click the app's own back control.
- `orientation`. A worker that reports precise orientation, as Revyl's Android emulators do, rotates
  to all four sides. Any other worker, such as an iOS simulator, rotates to `portrait` and
  `landscape-left` only, and refuses the other two. Neither releases the rotation lock,
  so `orientation auto` refuses.
- `settings appearance` (`light`, `dark`, or `toggle`), `settings location set <lat> <lon>`,
  `settings permission`, and `settings clear-app-state`. A session attached with a device
  credential refuses these four, and every `settings location` form (`on`, `off`, and `set`),
  with `provider-device-credential-limit`; the Android `location on` answer below does not apply
  to it. On iOS, `settings reset-keychain` also works. On a session the plugin rents, Revyl
  starts every Android device with location services on, so `settings location on`
  succeeds there without changing anything, and `settings location off` refuses, because Revyl
  cannot switch location services off. On iOS, `settings location on|off` refuses; grant the app
  location with `settings permission grant location`. `settings permission` refuses
  `location-always`, `contacts-limited`, and `--mode limited`. Revyl's iOS simulators refuse `camera` and `notifications`.

The plugin refuses every other command with a reason that names the substitute. It does not
report a refused command as a success:

- Revyl refuses `open --launch-args` with `unsupported-provider-mode` before it clears app data,
  stops the app or opens a URL. To open a deep link, use `open <url>` without launch arguments.
- `type` refuses and points at `fill`, because Revyl enters text at a point rather than into the
  field the platform happens to focus.
- `gesture pinch`, `rotate`, `transform`, `tap`, and `drag`, two-finger `gesture pan`, and
  `gesture pan --hold-ms` refuse, because Revyl has no multi-touch or held-drag action.
  `gesture swipe split-view-left|split-view-right|split-view-exit` refuses with
  `split_view_unavailable`, because a straight drag cannot enter or leave Split View.
- `keyboard`, `clipboard` (read and write), `alert`, `fold`, `telephony`, and `tv-remote` are not
  supported. Revyl has no pasteboard action.
- The other `settings` refuse: `wifi`, `airplane`, `mobile-data`, `bluetooth`, `animations`,
  `text-size`, `locale`, `timezone`, `faceid`, `touchid`, and `fingerprint`. Revyl's devices refuse airplane mode, and the
  worker has no action for the rest.
- `reinstall` refuses, as described above.
- `uninstall`, `apps`, `push`, `logs`, `network dump`, and `recordings` are not
  supported by this version of the plugin.
- `port reverse` is unavailable. Publish your app server at a public HTTPS URL instead of pointing
  Metro at `localhost`.

`devices` lists only the device your own session rented.

## Run it in CI

The plugin reads only `REVYL_API_KEY` and the optional `REVYL_API_URL`, so one secret is enough. Name the session once for the job, so that every step reaches the same connection:

```yaml
env:
  AGENT_DEVICE_SESSION: revyl-${{ github.run_id }}
steps:
- run: npm install -g agent-device && agent-device plugins add @agent-device/revyl
- run: agent-device connect revyl --platform android --provider-app "$APP_URL"
- run: agent-device open com.example.app
- run: agent-device disconnect
  if: always()
```

Keep the `disconnect`: it is what ends the rented device when a run fails before `close`.

A running daemon keeps the `REVYL_API_KEY` it started with. If your shell holds a different one, the
first command that allocates a device refuses before it rents one. Run `agent-device daemon stop`
with the same `--state-dir`, then rerun the command. See
[Change credentials while the daemon runs](/docs/device-clouds#change-credentials-while-the-daemon-runs).

To use a staging or private Revyl backend, set `REVYL_API_URL` to its origin, for example
`https://backend.example.com`. It must be HTTPS; plain HTTP is accepted only for a loopback address,
which is what a local fake of the API is for. Build uploads go only to public HTTPS storage, so a
private or staging backend that returns private storage URLs cannot install local builds.

## Book a Revyl device through DeviceRouter

[Compare Revyl with other hosted providers](https://router.agent-device.dev/providers) by price, connect time and supported features.

`agent-device connect cloud` can book a Revyl device through [DeviceRouter](/docs/device-clouds#devicerouter)
without a Revyl API key. `REVYL_API_KEY` is not used, and `disconnect` ends the session through
DeviceRouter. DeviceRouter issues a token that works only for that session. The plugin sends device
actions straight to Revyl with that token. For `install`, it asks DeviceRouter at
`https://api.agent-device.dev` for an upload URL and to start the install, with a second token that
works only there. The app uploads to the returned URL without either token, and the plugin checks
the install status on Revyl with the session token. Each token goes only to its own destination.
DeviceRouter books Revyl only for agent-device 0.22.2 or later.

A booked Revyl device can expire after any five-minute pause between device commands. Run
`agent-device disconnect` in that session, then connect again. If the device expired during a
build, the CLI keeps the app. Run the printed install command after connecting.

The token can end before the session does. Device commands then fail with
`cloud_attachment_token_rejected`; run the same `connect cloud` again to renew it for the same
device. `connect cloud` also renews a token that ends within 5 minutes.

`install` reports the same reason when DeviceRouter refuses the second token, and
`cloud_session_ended` when the session ended. `provider-unreachable` from `install` means the plugin
or DeviceRouter could not reach Revyl. The session keeps running, but the install request may have
reached Revyl, so check whether the app installed before you retry.

- `provider-attachment-origin-refused`: the session names a Revyl URL that is not on
  `https://backend.revyl.ai`. The plugin sends nothing; run `disconnect` and book again.
- `provider-auth-rejected`: Revyl refused the action for this session. Retrying does not help.
- `provider-device-credential-limit`: with `UNSUPPORTED_OPERATION`, an attached session refuses
  `settings appearance`, `settings location`, `settings permission`, and
  `settings clear-app-state`, because Revyl runs them only for an account credential. The plugin
  sends nothing, and the credential is valid.
- `provider-attachment-invalid`: the saved session has no Revyl URLs, for example a session that an
  older agent-device booked, or DeviceRouter routes that are incomplete, not on
  `https://api.agent-device.dev`, or not under this session's `/v1/sessions/<id>/revyl/` path. Run
  `disconnect` and book again.
- `client_upgrade_required` from `connect cloud`: this agent-device is too old to book Revyl
  through DeviceRouter. Run `npm install -g agent-device@latest`, then connect again.
- `vendor_unavailable` can mean a busy device or a provider outage. A refused booking starts no
  session. Wait the reported delay and run `connect` again, or choose another `--vendor`.
  If renewal of an established session returns `vendor_unavailable`, the session keeps running.
  Run `connect` again later or `disconnect` to end it. If renewal fails during the first connection
  check, `connect` rolls back the new session.

## Use it from JavaScript

Install and connect the plugin as described above. Use the same shell so the
client uses the CLI's state directory and Revyl credentials:

```ts
import { createAgentDeviceClient, ensureDaemon } from 'agent-device';

await ensureDaemon();
const client = createAgentDeviceClient({ session: 'checkout-ios' });
```

If you passed `--state-dir` to the CLI, pass the same `stateDir` to both
`ensureDaemon()` and `createAgentDeviceClient()`. Call `client.apps.open()` to start
work on the session and rent a device.

## Troubleshoot

- `UNAUTHORIZED` from `connect`: `REVYL_API_KEY` is not a key that backend accepts, or `REVYL_API_URL`
  points at a different environment than the key was issued for.
- A start that never becomes ready reports `provider-not-ready` or `provider-start-failed` and stops
  the run it started, so a failed `open` does not leave a rented device. Retry, then check that Revyl
  has a device of the requested model and OS version.
- `snapshot` on iOS can fail with HTTP 500 while the simulator's accessibility service briefly
  returns nothing. The plugin retries the read; if it still fails, run `snapshot` again.
- A device that Revyl released while your session was open reports `provider-session-gone`. Run
  `close` and `open` again to rent a fresh one.
- An `open` still waiting for its device when its lease is released reports `provider-lease-releasing`.
  That lease is ending; run `open` again, which allocates a new lease and rents a fresh device. An
  `open` that names no deadline stops waiting for a device after 370 s.
