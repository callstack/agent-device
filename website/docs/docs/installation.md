---
title: Installation
description: Install agent-device for AI agent app automation, mobile testing, simulator and emulator workflows, desktop app verification, and version-matched CLI help.
---

Install `agent-device` on the machine where your coding agent runs terminal commands.

If your Linux runner has no local device, use a [hosted iOS simulator or Android emulator](/docs/device-clouds#devicerouter) through DeviceRouter (paid Early Access). You can [try it with Settings](https://router.agent-device.dev/docs/quickstart) before you build an app.

## Requirements

- Node.js 22.12 or newer
- Node.js 24 or newer for web automation. Web commands fail on older Node.js versions, so check
  `node --version` in the shell that runs `agent-device web setup` and `agent-device doctor`
  before you trust a web result.
- Xcode for local iOS simulator and device automation (`simctl` and `devicectl`). `agent-device` uses
  the Xcode in `DEVELOPER_DIR`, otherwise the one from `xcode-select -p`. A `DEVELOPER_DIR`
  exported in the shell where you run `agent-device` applies to that command, even when a local
  daemon is already running; without it, the daemon uses the environment it started in. Set
  `DEVELOPER_DIR=""` to use the daemon host's `xcode-select` selection instead.
- Android SDK and ADB for local Android, Android TV, and Fire TV devices running Fire OS. Some hosted providers, such as [ADC](/docs/adc), also require Android SDK Platform-Tools on the host that runs the daemon.
- HarmonyOS Command Line Tools for HarmonyOS (`hdc` available through `HDC_SDK_PATH`, `DEVECO_SDK_HOME`, or `HARMONYOS_COMMAND_LINE_TOOLS`), plus the HarmonyOS platform plugin (see [HarmonyOS prerequisites](#harmonyos-prerequisites))
- Amazon Vega Developer Tools, and an SDK-matched Vega Virtual Device or Vega OS TV hardware in developer mode, for Vega OS TV
- Linux desktop tools (`xdotool` or `ydotool`, a clipboard tool, a screenshot tool, and `python3` with `python3-gi`) plus the Linux platform plugin for Linux desktop targets (see [Linux prerequisites](#linux-prerequisites))
- Swift 5.9 or newer (Xcode command-line tools) plus the macOS platform plugin for macOS desktop targets (see [macOS desktop notes](#macos-desktop-notes)). The plugin builds its local macOS helper on first use

## Global install

```bash
npm install -g agent-device@latest
agent-device doctor
agent-device --version
agent-device help
```

Run `agent-device doctor` yourself after installing to check that local devices, toolchains, and
dev servers are ready before you hand the CLI to an agent.

A global install gives agents a stable `agent-device` command. Start with the core workflow guide; [Commands](/docs/commands) lists the other help topics:

```bash
agent-device help workflow
```

For Cursor, Codex, Claude Code, Windsurf, Cline, Goose, skills, and project rules, see [AI agent setup](/docs/agent-setup); to expose commands as MCP tools with `agent-device mcp`, see [MCP server](/docs/agent-setup#mcp-server). If an agent can't find `agent-device` after a global install, see [Fix a missing agent-device command](/docs/agent-setup#fix-a-missing-agent-device-command). For the first app automation commands, see [Quick start](/docs/quick-start).

## Update the CLI

Interactive CLI runs periodically check npm for a newer `agent-device` release in the background. When one is available, the CLI suggests reinstalling globally:

```bash
npm install -g agent-device@latest
agent-device doctor
agent-device --version
```

Set `AGENT_DEVICE_NO_UPDATE_NOTIFIER=1` to disable the notice.

## Without installing

```bash
npx agent-device@latest --version
npx agent-device@latest help workflow
npx agent-device@latest open Settings --platform ios
```

One-off `npx` use is fine for you and for scripts that intentionally fetch from npm. For agents, use a global install, a project-local install, or a version pinned by you or your project config, so repeated commands resolve to a known CLI.

## HarmonyOS prerequisites

Install the HarmonyOS Command Line Tools so `hdc` resolves, then install the HarmonyOS platform plugin:

```bash
agent-device plugins add @agent-device/harmonyos
agent-device devices --platform harmonyos
```

- The plugin reads `hdc` from the daemon host's `PATH`, or from a toolchain root named by `HDC_SDK_PATH`, `DEVECO_SDK_HOME`, or `HARMONYOS_COMMAND_LINE_TOOLS`. Set the variable you use in the environment that starts the daemon. If the daemon is already running, stop it on its host with `agent-device daemon stop`. Pass the same `--state-dir` if you set one. Rerun the command on that host from a shell with the updated environment, then retry from your client.
- Without the plugin, a command that names `--platform harmonyos` fails with `details.reason: "plugin-not-installed"` and the install command. Commands that name no platform skip HarmonyOS.
- For what HarmonyOS supports, see [HarmonyOS command boundary](/docs/commands#harmonyos-command-boundary).

## Vega OS TV prerequisites

Install the Amazon Vega Developer Tools and a matching Vega SDK and Vega Virtual Device (VVD) with Amazon's installer, then load its environment and verify the tools:

```bash
source ~/vega/env
vega --version
vega doctor
vega device list
```

Install the Vega platform plugin before you run any `--platform vega` command:

```bash
agent-device plugins add @agent-device/vega
```

- Start and stop the local emulator with `vega virtual-device start` and `vega virtual-device stop`; `agent-device` does not boot it implicitly.
- For Vega OS TV hardware in developer mode, connect it with `vda connect <ip>:5555`. The Automation Toolkit service, which `snapshot`, `tap`, `fill`, `type`, and `keyboard dismiss` use, starts only after `/tmp/automation-toolkit.enable` exists on the device: run `vda -s <ip>:5555 shell touch /tmp/automation-toolkit.enable`, and run it again after a reboot.
- Appium is optional. You don't need it for device discovery, app lifecycle, or remote-button control.
- For selecting the VVD and what Vega OS supports, see [TV targets](/docs/commands#tv-targets).

## Fire TV prerequisites

A Fire TV device or emulator that runs Fire OS (Android-based) needs no extra tooling: enable ADB debugging in Settings > My Fire TV > Developer options, connect over the network, and automate it as an Android TV device.

```bash
adb connect 192.168.1.20:5555
agent-device devices --platform android
agent-device open <package> --platform android --target tv
```

Some Fire TV devices ship with Vega OS instead of Fire OS. Vega OS is a different OS and is supported in the Vega Virtual Device and on hardware in developer mode; see [Vega OS TV prerequisites](#vega-os-tv-prerequisites). For what a Fire TV gets on the Android TV backend, see [TV targets](/docs/commands#tv-targets).

## Linux prerequisites

Install the desktop tools for your session, then install the Linux platform plugin:

```bash
agent-device plugins add @agent-device/linux
agent-device devices --platform linux
```

- The Linux device is the machine the daemon runs on, so `devices --platform linux` answers one desktop only on a Linux host. An X11 session uses `xdotool`, `xclip` or `xsel`, and `scrot`, `import`, or `gnome-screenshot`. A Wayland session uses `ydotool` (**1.0 or newer**), `wl-clipboard`, and `grim` or `gnome-screenshot`.
- On Wayland, `ydotool` 0.1.x (packaged by Debian 11/12 and Ubuntu 22.04–25.10) ignores `--absolute`, `-x`/`-y`, `--wheel`, and v1 click codes while exiting 0; install `ydotool` >= 1.0 instead. Configure a `flat` pointer acceleration profile for the `ydotoold` virtual device (for example in Sway: `input "9011:26214:ydotoold_virtual_device" accel_profile flat` or `input type:pointer accel_profile flat`), because `adaptive` acceleration makes `ydotool mousemove --absolute` overshoot the target coordinates.
- Snapshots read the AT-SPI2 tree through a Python helper the plugin ships, so install `python3-gi` and `gir1.2-atspi-2.0`, and keep an AT-SPI2 registry running on the session's D-Bus bus.
- The plugin resolves every tool from the daemon host's `PATH`. Set that in the environment that starts the daemon.
- Without the plugin, a command such as `devices` or `open` that names `--platform linux` fails with `details.reason: "plugin-not-installed"` and the install command. `doctor` does not fail: when its toolchain platform is Linux, the toolchain row in `data.checks` carries the same reason in `evidence.reason`. Commands that name no platform skip Linux.

## macOS desktop notes

Install the macOS platform plugin before you use a macOS desktop target:

```bash
agent-device plugins add @agent-device/macos
agent-device devices --platform macos
```

- The plugin holds macOS desktop automation and its Swift helper. iOS and tvOS targets do not need it.
- Without the plugin, a command such as `devices` or `open` that names `--platform macos` fails with `details.reason: "plugin-not-installed"` and the install command. Commands that name no platform leave the Mac out.
- `audio probe` samples host system audio through the helper, so it needs the plugin for iOS simulator and Android emulator sessions too.
- macOS desktop automation uses a local `agent-device-macos-helper` for permission checks (`settings permission ...`), alert handling, and the `frontmost-app`, `desktop`, and `menubar` snapshot surfaces.
- The plugin builds the helper on first use and after updates, and caches it under `~/.agent-device/macos-helper/current/`.
- To use your own helper build, set `AGENT_DEVICE_MACOS_HELPER_BIN` to its absolute executable path.

## iOS physical device prerequisites

Run `agent-device help physical-device` for the same setup guidance from the CLI.

- Xcode is installed with `xcrun devicectl` and `xcrun xctrace` available.
- The device is paired, trusted, connected, unlocked when needed, and listed by `xcrun devicectl list devices`.
  A paired device that CoreDevice cannot reach (`tunnelState: unavailable`, for example unplugged and off the network) is listed by `devices` with `booted: false`. Commands refuse it with `details.kind: not_ready` and `details.tunnelState: unavailable`.
- Developer Mode is on in the device's Settings.
- The Apple runner must be signed before commands can run on the device. Start with Automatic Signing in Xcode and these environment variables; add the others below only when needed:
  - `AGENT_DEVICE_IOS_TEAM_ID`
  - `AGENT_DEVICE_IOS_BUNDLE_ID` (optional base bundle ID for the runner app; its tests use `<id>.uitests`)
- To find team IDs and Apple Development signing certificates, run `security find-identity -v -p codesigning`.
- If Xcode can't choose a provisioning profile, set `AGENT_DEVICE_IOS_PROVISIONING_PROFILE` to the profile name, not a file path.
- Set `AGENT_DEVICE_IOS_SIGNING_IDENTITY` only when `xcodebuild` asks for a specific identity.
- On a host with no Xcode sign-in (a CI or headless Mac), give the build an App Store Connect API key so automatic provisioning resolves without a GUI session: `AGENT_DEVICE_IOS_AUTH_KEY_PATH` (the `.p8` key file path), `AGENT_DEVICE_IOS_AUTH_KEY_ID`, and `AGENT_DEVICE_IOS_AUTH_KEY_ISSUER_ID`. Set all three or none. If only some are set, the runner build fails before it starts with `details.reason: signing_auth_key_incomplete`. The key path must name a readable regular file; a missing file, a directory, or an unusable path fails before the build starts with `details.reason: signing_auth_key_invalid_path`, naming the variable instead of the path.
- The profile and team must allow both `AGENT_DEVICE_IOS_BUNDLE_ID` and `<id>.uitests`.
- Free Apple Developer (Personal Team) accounts can fail with "bundle identifier is not available" for generic IDs. Set `AGENT_DEVICE_IOS_BUNDLE_ID` to a unique reverse-DNS value (for example `com.yourname.agentdevice.runner`).
- When the runner fails to start, `error.details.reason` is one of `signing_no_development_team`, `signing_provisioning_profile_missing`, `signing_auth_key_incomplete`, `signing_auth_key_invalid_path`, `bundle_identifier_already_registered`, `signing_unspecified`, `devtools_security_developer_mode_disabled` (the Mac's `DevToolsSecurity` setting, which says nothing about the device's Developer Mode toggle), `simulator_service_hub_unavailable`, `simulator_set_destination_not_found` (a `--ios-simulator-device-set` simulator the selected Xcode cannot resolve, which names the set), `device_developer_mode_disabled`, `device_developer_disk_image_unavailable`, `runner_listener_port_in_use` (the runner listener hit `EADDRINUSE` binding its assigned port), `runner_automation_mode_stalled` (a physical iPhone or iPad timed out enabling UI Automation or `testmanagerd` did not reply to control-session initiation before the connect deadline), or `build_failed_unclassified` when the cause is unknown. Branch on `details.reason` and follow `hint`; the error code is `COMMAND_FAILED` for every reason.
- `simulator_service_hub_unavailable` means the selected Xcode is too old for the host macOS: macOS refuses to load that Xcode's `DTServiceHub`, so every iOS Simulator runner start fails. Commands the runner doesn't serve keep working — `open`, and a `snapshot` or `screenshot` the simulator bridge answers — while a capture the runner has to serve (`snapshot --actions`, `snapshot --observe-only`, or one the bridge can't answer) fails the same way. The `DTServiceHub` refusal is visible in `runner.log`. Fix it on the machine running the daemon: `xcode-select -s /Applications/Xcode.app`, or start the daemon with `DEVELOPER_DIR=/Applications/Xcode.app`, pointing at an Xcode that supports this macOS. The command fails as soon as the refusal reaches `runner.log` instead of waiting out the connect timeout, and the failure is not retried or rebuilt, because neither can change which Xcode the host can load.
- The two `device_*` reasons come from the device itself (`xcrun devicectl device info details`), checked before the runner builds. `device_developer_mode_disabled` means the Developer Mode toggle in Settings is off; turn it on. `device_developer_disk_image_unavailable` means Developer Mode is on but the developer disk image isn't available yet, usually because device support is still installing; wait and retry.
- The first run builds the Apple runner and takes longer than later commands. Keep the device connected; if setup times out, retry with `--debug` to see signing and build diagnostics.
- If you set `AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH` together with `AGENT_DEVICE_IOS_CLEAN_DERIVED`, keep the path in a subdirectory of the project's `.tmp/` directory. For any other path, the command fails instead of cleaning it, and the error hint names both fixes.

## Troubleshoot daemon startup and upgrades

If the daemon fails to start, retry with `--debug` and check the state directory and diagnostics. `agent-device session state-dir` prints the resolved directory without starting a daemon.

Before you upgrade from a version that predates the current daemon lock format, stop every older client and daemon that uses the state directory, using their original CLI. Don't let older versions restart while the upgraded version runs. To run several versions at once, give each its own environment and state directory.

If you ran a source checkout from before state directories were per worktree, stop its daemon in `~/.agent-device` from that older checkout:

```sh
AGENT_DEVICE_STATE_DIR="$HOME/.agent-device" pnpm clean:daemon
```

An upgraded checkout uses a different default directory, so a plain `pnpm clean:daemon` there doesn't reach the old daemon.

The daemon refuses to start when it finds a legacy lock file or can't verify who owns the state directory. Before you recover manually, confirm that every client and daemon using the directory has stopped. Deleting `daemon.json` or `daemon.lock` alone is not a safe reset.

Packaged installs use `~/.agent-device` by default; source checkouts use a per-worktree directory under `~/.agent-device/dev/`. Set `AGENT_DEVICE_STATE_DIR` or pass `--state-dir` to override either default. Keep that directory private to your own account: it holds the daemon's record, log, and recordings, so agent-device refuses to use one another account owns or can write, or one that is a symbolic link. [Supported environment variables](/docs/configuration#supported-environment-variables) states what a state directory must look like and how to fix one.

In a source checkout, `pnpm clean:daemon --prune-dev` first stops the current checkout's daemon; the 14-day inactivity rule below does not apply to it. It then finds development state directories with no activity for 14 days (by the newest modification time of the directory and its immediate children) and removes daemon registrations it can confirm are abandoned. It keeps the directories, session artifacts, and logs.
