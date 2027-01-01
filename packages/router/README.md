# @agent-device/router

Use [DeviceRouter](https://router.agent-device.dev) with `agent-device` to run mobile tests
on cloud iOS simulators and Android emulators from your terminal, an AI agent or CI.
After you sign in, `agent-device connect cloud` automatically installs this package and
any missing provider plugins for ADC, Limrun, Revyl and run.cloud.

## Capture a screenshot without an app build

You need Node.js 22.12 or later and [Early Access approval](https://router.agent-device.dev/#waitlist).
For paid business use, finish billing setup and add prepaid credit before booking.
If your team has a Sponsored plan, the session counts against its budget.

Install the CLI and approve sign-in in your browser.

```sh
npm install -g agent-device
agent-device auth login
```

This example books an iOS simulator for up to five minutes with a $0.50 total spending cap.
It opens Settings and saves `settings.png` in the current directory. The shell attempts
to disconnect even if a command fails.

```sh
(
  set -e
  session="settings-$(node -p 'crypto.randomUUID()')"
  trap 'agent-device disconnect --session "$session"' EXIT
  # Agents must verify user approval for five minutes and a $0.50 cap before booking.
  # If either limit is unapproved or the approved time is shorter, stop here.
  agent-device connect cloud --platform ios --max-minutes 5 --max-usd 0.50 --session "$session"
  agent-device open Settings --session "$session"
  agent-device screenshot ./settings.png --session "$session"
)
```

For an Android emulator, replace `--platform ios` with `--platform android`. For Limrun
Android, install Android SDK Platform-Tools and put `adb` on your `PATH`.

To save screenshots as CI artifacts, follow the
[DeviceRouter GitHub Actions guide](https://router.agent-device.dev/docs/ci).

## Manage provider plugins

The CLI keeps the versions of plugins you already installed. If you remove a bundled
plugin, the next `connect cloud` installs it again.

If automatic installation fails, the CLI can still book a device from an available
provider at a higher rate within your cap. To retry installation, run the command
the CLI prints, including any release tag. To install all plugins before booking, run
`agent-device plugins add @agent-device/router`.

After manual plugin changes, close your sessions and run `agent-device daemon stop`
before reconnecting. If you started the daemon with `--state-dir`, pass the same
`--state-dir` to `daemon stop`.

See [Device clouds](https://agent-device.dev/docs/device-clouds#devicerouter) for
provider requirements and device selection.
