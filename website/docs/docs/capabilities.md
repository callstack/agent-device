---
title: Capabilities
description: Which commands each target supports, read from the runtime code that decides it.
---

The target tables below are generated from the runtime command-admission facts that back the `capabilities` command: a command that leaves the code leaves this page. Labels, limits, and integration rows are maintained beside the generator, and command availability does not establish support for every operation, subcommand, or device model.

**Yes** means the facts admit every command in that row on the target and every operation the row advertises. **No** means at least one is refused. A qualified cell names the operations that answer there. Targets that share the same available operations print as one column.

Physical iOS devices that `devicectl` does not return use the XCTest backend rather than CoreDevice, and `devices` can leave out one that macOS `usbmuxd` does not list. They support open/close, interactions, snapshots, and screenshots, while app inventory, installation, logs, performance sampling, recording, deep links, and launch arguments need CoreDevice.

One capability depends on the agent machine rather than the target: system audio sampling works only when the daemon runs on macOS, which is what this page assumes, and it needs the `@agent-device/macos` plugin on that host — the sampler lives there — for a macOS, iOS simulator, or Android emulator session.

Check the device in front of you rather than trusting a table:

```bash
agent-device capabilities --platform ios --device "iPhone 17 Pro"
agent-device capabilities --session my-session --json
```

A provider column answers for that provider in its default configuration. Provider credentials, device selection, and artifact retrieval live on the provider pages. For the ADC, Expo Simulators, run.cloud, and Simlock pools columns of [DeviceRouter](https://agent-device.dev/router), a cell reads "per plugin docs" when it comes from the plugin documentation, "Supported by the plugin" when the plugin code confirms support, "per the commands reference" and "per the CLI argument check" when it comes from that source, "verified live" with a date when a live run confirmed it, and **unverified** when no source covers it yet. The provider router capabilities are listed on [Device clouds](/docs/device-clouds#devicerouter).

## Inspect and verify the UI

### Inspect and verify the UI: mobile targets

| Capability and reference | iOS Simulator | iOS device (CoreDevice) | Android emulator | Android device | HarmonyOS emulator | HarmonyOS device |
| --- | --- | --- | --- | --- | --- | --- |
| [Accessibility snapshot, snapshot diff, and audit](/docs/snapshots) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Refs, selectors, element lookup, and attribute reads](/docs/selectors) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Focus an element](/docs/selectors) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Screenshots](/docs/commands#media-and-logs) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Wait for text, selectors, and timeouts](/docs/commands#wait-and-alerts) | Yes | Yes | Yes | Yes | Yes | Yes |

### Inspect and verify the UI: TV targets

| Capability and reference | Android TV emulator | Android TV / Fire OS device | tvOS Simulator | tvOS device | Vega OS (VVD) / Vega OS device |
| --- | --- | --- | --- | --- | --- |
| [Accessibility snapshot, snapshot diff, and audit](/docs/snapshots) | Yes | Yes | Yes | Yes | Snapshot and diff; audit is refused |
| [Refs, selectors, element lookup, and attribute reads](/docs/selectors) | Yes | Yes | Yes | Yes | Yes |
| [Focus an element](/docs/selectors) | Yes | Yes | Yes | Yes | No |
| [Screenshots](/docs/commands#media-and-logs) | Yes | Yes | Yes | Yes | No |
| [Wait for text, selectors, and timeouts](/docs/commands#wait-and-alerts) | Yes | Yes | Yes | Yes | Yes |

### Inspect and verify the UI: desktop and web targets

| Capability and reference | macOS desktop | macOS app | Linux desktop | Web browser |
| --- | --- | --- | --- | --- |
| [Accessibility snapshot, snapshot diff, and audit](/docs/snapshots) | Yes | Yes | Yes | Yes |
| [Refs, selectors, element lookup, and attribute reads](/docs/selectors) | Yes | Yes | Yes | Yes |
| [Focus an element](/docs/selectors) | Yes | Yes | Yes | Yes |
| [Screenshots](/docs/commands#media-and-logs) | Yes | Yes | Yes | Yes |
| [Wait for text, selectors, and timeouts](/docs/commands#wait-and-alerts) | Yes | Yes | Yes | Yes |

### Inspect and verify the UI: hosted provider sessions

| Capability and reference | BrowserStack Android / TestMu AI Android | BrowserStack iOS / TestMu AI iOS | AWS Device Farm Android | AWS Device Farm iOS | Limrun iOS | Limrun Android | Revyl iOS | Revyl Android | ADC | Expo Simulators | run.cloud | Simlock pools |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [Accessibility snapshot, snapshot diff, and audit](/docs/snapshots) | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | `snapshot -i` works (per plugin docs) | `snapshot -i` works (per plugin docs) | `snapshot -i` works (per plugin docs) | `snapshot -i` works (per plugin docs) |
| [Refs, selectors, element lookup, and attribute reads](/docs/selectors) | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | unverified | unverified | unverified | unverified |
| [Focus an element](/docs/selectors) | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | unverified | unverified | unverified | unverified |
| [Screenshots](/docs/commands#media-and-logs) | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | unverified | unverified | unverified | unverified |
| [Wait for text, selectors, and timeouts](/docs/commands#wait-and-alerts) | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | unverified | unverified | unverified | unverified |

What a **Yes** does not claim:

- **Accessibility snapshot, snapshot diff, and audit**: A capture returns a tree only when the app or desktop exposes an accessibility tree.

## Interact with the app

### Interact with the app: mobile targets

| Capability and reference | iOS Simulator | iOS device (CoreDevice) | Android emulator | Android device | HarmonyOS emulator | HarmonyOS device |
| --- | --- | --- | --- | --- | --- | --- |
| [Tap, press, and fill](/docs/commands#interactions) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Type into the focused field](/docs/commands#interactions) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Long press](/docs/commands#interactions) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Scroll](/docs/commands#scroll) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Gesture plans and swipes](/docs/commands#pointer-and-gestures) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Hover and viewport size](/docs/commands#web-automation) | No | No | No | No | No | No |
| [Read, accept, and dismiss system alerts](/docs/commands#wait-and-alerts) | Yes | Yes | Yes | Yes | No | No |
| [Keyboard dismiss, enter, status, and shortcuts](/docs/commands#keyboard) | Yes | Yes | Dismiss, enter, and status only | Dismiss, enter, and status only | Dismiss and enter only | Dismiss and enter only |
| [VoiceOver status and speech](/docs/commands#voiceover) | Yes | Yes | No | No | No | No |
| [React Native overlay dismissal](/docs/commands#react-native-overlays) | Yes | Yes | Yes | Yes | Yes | Yes |

### Interact with the app: TV targets

| Capability and reference | Android TV emulator | Android TV / Fire OS device | tvOS Simulator | tvOS device | Vega OS (VVD) / Vega OS device |
| --- | --- | --- | --- | --- | --- |
| [Tap, press, and fill](/docs/commands#interactions) | Yes | Yes | Yes | Yes | Yes |
| [Type into the focused field](/docs/commands#interactions) | Yes | Yes | Yes | Yes | Yes |
| [Long press](/docs/commands#interactions) | Yes | Yes | Yes | Yes | No |
| [Scroll](/docs/commands#scroll) | Yes | Yes | Yes | Yes | No |
| [Gesture plans and swipes](/docs/commands#pointer-and-gestures) | Yes | Yes | Yes | Yes | No |
| [Hover and viewport size](/docs/commands#web-automation) | No | No | No | No | No |
| [Read, accept, and dismiss system alerts](/docs/commands#wait-and-alerts) | Yes | Yes | Yes | No | No |
| [Keyboard dismiss, enter, status, and shortcuts](/docs/commands#keyboard) | Dismiss, enter, and status only | Dismiss, enter, and status only | No | No | Dismiss only; status, enter, and shortcuts unsupported |
| [VoiceOver status and speech](/docs/commands#voiceover) | No | No | No | No | No |
| [React Native overlay dismissal](/docs/commands#react-native-overlays) | Yes | Yes | Yes | Yes | Yes |

### Interact with the app: desktop and web targets

| Capability and reference | macOS desktop | macOS app | Linux desktop | Web browser |
| --- | --- | --- | --- | --- |
| [Tap, press, and fill](/docs/commands#interactions) | Yes | Yes | Yes | Yes |
| [Type into the focused field](/docs/commands#interactions) | Yes | Yes | Yes | Yes |
| [Long press](/docs/commands#interactions) | Yes | Yes | Yes | No |
| [Scroll](/docs/commands#scroll) | Yes | Yes | Yes | Yes |
| [Gesture plans and swipes](/docs/commands#pointer-and-gestures) | Yes | Yes | Yes | No |
| [Hover and viewport size](/docs/commands#web-automation) | No | No | No | Yes |
| [Read, accept, and dismiss system alerts](/docs/commands#wait-and-alerts) | Yes | Yes | No | No |
| [Keyboard dismiss, enter, status, and shortcuts](/docs/commands#keyboard) | No | No | No | No |
| [VoiceOver status and speech](/docs/commands#voiceover) | No | No | No | No |
| [React Native overlay dismissal](/docs/commands#react-native-overlays) | Yes | Yes | Yes | Yes |

### Interact with the app: hosted provider sessions

| Capability and reference | BrowserStack Android / TestMu AI Android | BrowserStack iOS / TestMu AI iOS | AWS Device Farm Android | AWS Device Farm iOS | Limrun iOS | Limrun Android | Revyl iOS | Revyl Android | ADC | Expo Simulators | run.cloud | Simlock pools |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [Tap, press, and fill](/docs/commands#interactions) | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | unverified | unverified | unverified | unverified |
| [Type into the focused field](/docs/commands#interactions) | Yes | Yes | Yes | Yes | Yes | Yes | No | No | unverified | unverified | unverified | unverified |
| [Long press](/docs/commands#interactions) | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | unverified | unverified | unverified | unverified |
| [Scroll](/docs/commands#scroll) | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | unverified | unverified | unverified | unverified |
| [Gesture plans and swipes](/docs/commands#pointer-and-gestures) | Yes | Yes | Yes | Yes | Yes | Yes | One-finger only, on a worker that reports drag duration | One-finger only, on a worker that reports drag duration | unverified | unverified | Up to 2 fingers (per plugin docs) | unverified |
| [Hover and viewport size](/docs/commands#web-automation) | No | No | No | No | No | No | No | No | unverified | unverified | unverified | unverified |
| [Read, accept, and dismiss system alerts](/docs/commands#wait-and-alerts) | No | No | No | No | Yes | Yes | No | No | unverified | unverified | unverified | unverified |
| [Keyboard dismiss, enter, status, and shortcuts](/docs/commands#keyboard) | Dismiss, enter, and status only | Dismiss only | Dismiss, enter, and status only | Dismiss only | Yes | Dismiss, enter, and status only | No | No | unverified | unverified | unverified | unverified |
| [VoiceOver status and speech](/docs/commands#voiceover) | No | No | No | No | Yes | No | No | No | unverified | unverified | unverified | unverified |
| [React Native overlay dismissal](/docs/commands#react-native-overlays) | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | unverified | unverified | unverified | unverified |

What a **Yes** does not claim:

- **Tap, press, and fill**: Android types non-ASCII text through the test input method: automatically on emulators, and on physical devices only with `open --test-ime`.
- **Type into the focused field**: Revyl enters text only at a point, so it refuses `type`; use `fill` on the field instead.
- **Gesture plans and swipes**: Multi-touch plans are part of `gesture` where the target runs them; a plan using an operation the target lacks fails at that step.
- **Keyboard dismiss, enter, status, and shortcuts**: Use `keyboard press` for hardware shortcuts in a foreground iPhone or iPad app on the native Apple runner. For a visible keyboard, the Apple runner uses a recognized accessibility identifier to report the Return action as `returnKey` and the key's localized wording as `returnKeyLabel`. For example, the identifier `Search` gives `returnKey: "search"` even when the label is `"szukaj"`. If the runner cannot identify the action, it reports `unknown`. Only Android can report `none`.
- **VoiceOver status and speech**: Requires an open full-screen app on iOS or iPadOS 27 or later and an Apple runner built with Swift 6.4 or later.
- **React Native overlay dismissal**: The command runs wherever tapping runs; it answers `detected: false` on a surface with no React Native overlay. Only iOS and Android apps present dismissable development overlays.

## Apps and devices

### Apps and devices: mobile targets

| Capability and reference | iOS Simulator | iOS device (CoreDevice) | Android emulator | Android device | HarmonyOS emulator | HarmonyOS device |
| --- | --- | --- | --- | --- | --- | --- |
| [Open and close apps, URLs, and deep links](/docs/commands#navigation) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Install and reinstall an app](/docs/commands#app-install-in-place) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Uninstall an app](/docs/commands#app-uninstall) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Install from a source URL](/docs/commands#app-install-from-source-url) | Yes | Yes | Yes | Yes | No | No |
| [Installed app list](/docs/commands#app-state-and-app-lists) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Foreground app state](/docs/commands#app-state-and-app-lists) | Yes | Yes | Yes | Yes | Yes | Yes |
| [App switcher](/docs/commands#navigation) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Get the device ready and boot simulators and emulators](/docs/commands#navigation) | Yes | Yes | Yes | Yes | No | No |
| [Shut down a simulator or emulator](/docs/commands#navigation) | Yes | No | Yes | No | No | No |
| [Prepare the Apple runner](/docs/commands#prepare-apple-runner) | Yes | Yes | No | No | No | No |

### Apps and devices: TV targets

| Capability and reference | Android TV emulator | Android TV / Fire OS device | tvOS Simulator | tvOS device | Vega OS (VVD) / Vega OS device |
| --- | --- | --- | --- | --- | --- |
| [Open and close apps, URLs, and deep links](/docs/commands#navigation) | Yes | Yes | Yes | Yes | App open/close only; URLs and deep links rejected |
| [Install and reinstall an app](/docs/commands#app-install-in-place) | Yes | Yes | Yes | Yes | No |
| [Uninstall an app](/docs/commands#app-uninstall) | Yes | Yes | Yes | Yes | No |
| [Install from a source URL](/docs/commands#app-install-from-source-url) | Yes | Yes | Yes | Yes | No |
| [Installed app list](/docs/commands#app-state-and-app-lists) | Yes | Yes | Yes | Yes | No |
| [Foreground app state](/docs/commands#app-state-and-app-lists) | Yes | Yes | Yes | Yes | No |
| [App switcher](/docs/commands#navigation) | Yes | Yes | Yes | Yes | No |
| [Get the device ready and boot simulators and emulators](/docs/commands#navigation) | Yes | Yes | Yes | Yes | No |
| [Shut down a simulator or emulator](/docs/commands#navigation) | Yes | No | Yes | No | No |
| [Prepare the Apple runner](/docs/commands#prepare-apple-runner) | No | No | Yes | Yes | No |

### Apps and devices: desktop and web targets

| Capability and reference | macOS desktop | macOS app | Linux desktop | Web browser |
| --- | --- | --- | --- | --- |
| [Open and close apps, URLs, and deep links](/docs/commands#navigation) | Yes | Yes | Yes | Yes |
| [Install and reinstall an app](/docs/commands#app-install-in-place) | No | No | No | No |
| [Uninstall an app](/docs/commands#app-uninstall) | No | No | No | No |
| [Install from a source URL](/docs/commands#app-install-from-source-url) | No | No | No | No |
| [Installed app list](/docs/commands#app-state-and-app-lists) | Yes | Yes | No | No |
| [Foreground app state](/docs/commands#app-state-and-app-lists) | No | No | No | No |
| [App switcher](/docs/commands#navigation) | No | No | No | No |
| [Get the device ready and boot simulators and emulators](/docs/commands#navigation) | No | No | No | No |
| [Shut down a simulator or emulator](/docs/commands#navigation) | No | No | No | No |
| [Prepare the Apple runner](/docs/commands#prepare-apple-runner) | Yes | Yes | No | No |

### Apps and devices: hosted provider sessions

| Capability and reference | BrowserStack Android / TestMu AI Android | BrowserStack iOS / TestMu AI iOS | AWS Device Farm Android | AWS Device Farm iOS | Limrun iOS | Limrun Android | Revyl iOS | Revyl Android | ADC | Expo Simulators | run.cloud | Simlock pools |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [Open and close apps, URLs, and deep links](/docs/commands#navigation) | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | unverified | unverified | unverified | unverified |
| [Install and reinstall an app](/docs/commands#app-install-in-place) | Yes | Yes | No | No | Yes | Yes | Install only; reinstall refuses because Revyl cannot uninstall | Install only; reinstall refuses because Revyl cannot uninstall | Supported by the plugin for APKs; unverified live | Install: yes (per plugin docs) | Install: yes, verified live 2026-12-11 on iOS; reinstall unverified | Simlock refuses worker paths with `INVALID_ARGS` reason `REFUSED_BY_SIMLOCK` and requires an upload (per the Simlock proxy docs); a public agent-device daemon refuses host paths with `REMOTE_HOST_INPUT_DENIED` (per the commands reference); install itself unverified |
| [Uninstall an app](/docs/commands#app-uninstall) | No | No | No | No | Yes | Yes | No | No | Supported by the plugin; unverified live | unverified | unverified | unverified |
| [Install from a source URL](/docs/commands#app-install-from-source-url) | Yes | Yes | No | No | Yes | Yes | Yes | Yes | Supported by the plugin for APKs; unverified live | unverified | unverified | Requires an HTTP(S) URL, or the CLI returns `INVALID_ARGS` (per the CLI argument check); URL installation unverified |
| [Installed app list](/docs/commands#app-state-and-app-lists) | No | No | No | No | Yes | Yes | No | No | Supported by the plugin; unverified live | unverified | unverified | unverified |
| [Foreground app state](/docs/commands#app-state-and-app-lists) | No | No | No | No | XCTest foreground state; without runner state, checks the instance and returns session identity only | Yes | No | No | Supported by the plugin (package and activity); unverified live | unverified | unverified | unverified |
| [App switcher](/docs/commands#navigation) | Yes | Yes | Yes | Yes | Yes | Yes | No | No | unverified | unverified | unverified | unverified |
| [Get the device ready and boot simulators and emulators](/docs/commands#navigation) | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | unverified | unverified | unverified | unverified |
| [Shut down a simulator or emulator](/docs/commands#navigation) | No | No | No | No | Deletes a created instance; detaches from an existing instance | Deletes a created instance; detaches from an existing instance | No | No | unverified | unverified | unverified | unverified |
| [Prepare the Apple runner](/docs/commands#prepare-apple-runner) | No | No | No | No | Yes | No | No | No | unverified | unverified | unverified | unverified |

What a **Yes** does not claim:

- **Foreground app state**: On iOS and macOS a bound session that owns an app identity or surface answers this from its own state, even where the sessionless probe cannot see a foreground app.
- **Get the device ready and boot simulators and emulators**: On a simulator or emulator this starts the machine. On a physical or hosted device it waits for the device that is already provisioned to answer rather than starting one.

## Evidence and diagnostics

### Evidence and diagnostics: mobile targets

| Capability and reference | iOS Simulator | iOS device (CoreDevice) | Android emulator | Android device | HarmonyOS emulator | HarmonyOS device |
| --- | --- | --- | --- | --- | --- | --- |
| [Screen recording](/docs/commands#media-and-logs) | Yes | Yes | Yes | Yes | No | Yes |
| [App logs](/docs/debugging-profiling#logs) | Yes | Yes | Yes | Yes | Yes | Yes |
| [HTTP(S) request inspection](/docs/debugging-profiling#network-inspection) | Yes | Yes | Yes | Yes | No | No |
| [Performance samples (frames, memory, CPU profiles)](/docs/debugging-profiling#performance-snapshots) | Yes | Frames, memory, and CPU profiles; memory-snapshot artifact reports unavailable | Yes | Yes | Process RSS memory sample only; frames, memory-snapshot artifacts, CPU profiles, and native captures report unavailable | Process RSS memory sample only; frames, memory-snapshot artifacts, CPU profiles, and native captures report unavailable |
| [Audio probe](/docs/debugging-profiling#audio-probes) | Yes | No | Yes | No | No | No |

### Evidence and diagnostics: TV targets

| Capability and reference | Android TV emulator | Android TV / Fire OS device | tvOS Simulator | tvOS device | Vega OS (VVD) / Vega OS device |
| --- | --- | --- | --- | --- | --- |
| [Screen recording](/docs/commands#media-and-logs) | Yes | Yes | Yes | Yes | No |
| [App logs](/docs/debugging-profiling#logs) | Yes | Yes | Yes | Yes | No |
| [HTTP(S) request inspection](/docs/debugging-profiling#network-inspection) | Yes | Yes | Yes | Yes | No |
| [Performance samples (frames, memory, CPU profiles)](/docs/debugging-profiling#performance-snapshots) | Yes | Yes | Yes | Yes | No |
| [Audio probe](/docs/debugging-profiling#audio-probes) | Yes | No | Yes | No | No |

### Evidence and diagnostics: desktop and web targets

| Capability and reference | macOS desktop | macOS app | Linux desktop | Web browser |
| --- | --- | --- | --- | --- |
| [Screen recording](/docs/commands#media-and-logs) | Yes | Yes | No | Yes |
| [App logs](/docs/debugging-profiling#logs) | Yes | Yes | No | No |
| [HTTP(S) request inspection](/docs/debugging-profiling#network-inspection) | Yes | Yes | No | Yes |
| [Performance samples (frames, memory, CPU profiles)](/docs/debugging-profiling#performance-snapshots) | Yes | Yes | No | No |
| [Audio probe](/docs/debugging-profiling#audio-probes) | Yes | No | No | Page media probe only; host capture unsupported |

### Evidence and diagnostics: hosted provider sessions

| Capability and reference | BrowserStack Android / TestMu AI Android | BrowserStack iOS / TestMu AI iOS | AWS Device Farm Android | AWS Device Farm iOS | Limrun iOS | Limrun Android | Revyl iOS | Revyl Android | ADC | Expo Simulators | run.cloud | Simlock pools |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [Screen recording](/docs/commands#media-and-logs) | No | No | No | No | Yes | Yes | No | No | No (per plugin docs) | unverified | Refused by its plugin (per plugin docs) | unverified |
| [App logs](/docs/debugging-profiling#logs) | No | No | No | No | Yes | Yes | No | No | Yes, over the lease connection; stop before disconnect (per plugin docs) | unverified | Refused by its plugin (per plugin docs) | unverified |
| [HTTP(S) request inspection](/docs/debugging-profiling#network-inspection) | No | No | No | No | Yes | Yes | No | No | unverified | unverified | unverified | unverified |
| [Performance samples (frames, memory, CPU profiles)](/docs/debugging-profiling#performance-snapshots) | No | No | No | No | Memory footprint samples and memory-report text snapshots; frames, memgraph files, native captures, and CPU profiles are unavailable | Frame and memory samples and HPROF heap snapshots; native captures and CPU profiles are unavailable | No | No | Yes. Frame reads reset the app’s frame counters; an HPROF snapshot needs an app that permits heap dumps; native captures need the device’s `simpleperf` or `perfetto` binary, and a missing binary fails with `UNSUPPORTED_OPERATION` ([requirements](/docs/adc#read-performance-data)) (per plugin docs) | unverified | unverified | unverified |
| [Audio probe](/docs/debugging-profiling#audio-probes) | No | No | No | No | No | No | No | No | unverified | unverified | unverified | unverified |

What a **Yes** does not claim:

- **Screen recording**: A cabled iPhone or iPad records its USB screen-capture source near 60 fps when the app that runs the daemon has macOS camera access and its capture source appears. agent-device learns the source of a device on a recording when every other Apple device and capture source with the device name is learned for another device; later recordings of that device open the learned source while it has the device name, and otherwise match by name; only a newer exact match replaces what was learned. It falls back to runner screenshots before its first frame otherwise: no audio, the screen must be awake and unlocked, and frames are dropped while the screen is turned away from the orientation it started in. Otherwise an iOS physical device records runner screenshots, not a native video stream: no audio, and dropped frames are expected. An Android clip covers 180 seconds, and a longer recording arrives as chunks.
- **HTTP(S) request inspection**: Local native app sessions inspect the HTTP(S) entries present in the session app log; traffic absent from those logs is not captured. The three WebDriver provider clouds refuse a live dump: their traffic is on the provider side, and TestMu AI can return provider network-log artifacts after the session ends. Managed web sessions inspect the browser request history.
- **Audio probe**: A simulator, emulator, or macOS desktop session samples host system audio, which works on a macOS agent host and needs Screen Recording permission there. The sampler is the `@agent-device/macos` plugin, so every one of those sessions needs the plugin installed.

## System and hardware

### System and hardware: mobile targets

| Capability and reference | iOS Simulator | iOS device (CoreDevice) | Android emulator | Android device | HarmonyOS emulator | HarmonyOS device |
| --- | --- | --- | --- | --- | --- | --- |
| [Back](/docs/commands#navigation) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Home](/docs/commands#navigation) | Yes | Yes | Yes | Yes | Yes | Yes |
| [Set screen orientation](/docs/commands#navigation) | Set only; unlock unsupported | Set only; unlock unsupported | Yes | Yes | No | No |
| [Phone hardware buttons](/docs/commands#navigation) | No | Volume only | Yes | Yes | No | No |
| [iPhone Action Button](/docs/commands#navigation) | Models with an Action Button only | Models with an Action Button only | No | No | No | No |
| [Shake](/docs/commands#navigation) | Yes | No | Yes | No | No | No |
| [Lock screen](/docs/commands#navigation) | Yes | No | Yes | Yes | No | No |
| [Foldable pose](/docs/commands#navigation) | Foldable models only | No | Foldable models only | No | No | No |
| [TV remote keys](/docs/commands#tv-targets) | No | No | No | No | No | No |
| [System and app settings helpers](/docs/commands#settings-helpers) | Yes | USB-connected CoreDevice phones: Wi-Fi and Airplane Mode switches; other settings and reads unsupported | Yes | Yes | Clear app state only; other settings and reads unsupported | Clear app state only; other settings and reads unsupported |
| [Clipboard read and write](/docs/commands#clipboard) | Yes | No | Read with the test IME, write with `cmd clipboard` | Read with the test IME, write with `cmd clipboard` | No | No |
| [App Group file pull (iOS)](/docs/commands#app-group-file-pull-ios) | Yes | Yes | No | No | No | No |
| [Push notification simulation](/docs/commands#push-notification-simulation) | Yes | No | Yes | Yes | No | No |
| [Add a photo to the gallery](/docs/commands#photo-gallery) | Yes | No | Yes | Yes | No | No |
| [Play audio through the microphone](/docs/commands#voice-input-on-ios-simulator) | Yes | No | No | No | No | No |
| [App event triggers through the app hook](/docs/commands#app-event-triggers-app-hook) | Yes | Yes | Yes | Yes | No | No |
| [Call and SMS simulation](/docs/commands#navigation) | No | No | Yes | No | No | No |

### System and hardware: TV targets

| Capability and reference | Android TV emulator | Android TV / Fire OS device | tvOS Simulator | tvOS device | Vega OS (VVD) / Vega OS device |
| --- | --- | --- | --- | --- | --- |
| [Back](/docs/commands#navigation) | Yes | Yes | Yes | Yes | Yes |
| [Home](/docs/commands#navigation) | Yes | Yes | Yes | Yes | Yes |
| [Set screen orientation](/docs/commands#navigation) | Yes | Yes | No | No | No |
| [Phone hardware buttons](/docs/commands#navigation) | No | No | No | No | No |
| [iPhone Action Button](/docs/commands#navigation) | No | No | No | No | No |
| [Shake](/docs/commands#navigation) | No | No | No | No | No |
| [Lock screen](/docs/commands#navigation) | No | No | No | No | No |
| [Foldable pose](/docs/commands#navigation) | Foldable models only | No | No | No | No |
| [TV remote keys](/docs/commands#tv-targets) | Yes | Yes | Yes | Yes | Yes |
| [System and app settings helpers](/docs/commands#settings-helpers) | Yes | Yes | Set only; no reads | No | No |
| [Clipboard read and write](/docs/commands#clipboard) | Read with the test IME, write with `cmd clipboard` | Read with the test IME, write with `cmd clipboard` | Yes | No | No |
| [App Group file pull (iOS)](/docs/commands#app-group-file-pull-ios) | No | No | Yes | Yes | No |
| [Push notification simulation](/docs/commands#push-notification-simulation) | Yes | Yes | Yes | No | No |
| [Add a photo to the gallery](/docs/commands#photo-gallery) | No | No | No | No | No |
| [Play audio through the microphone](/docs/commands#voice-input-on-ios-simulator) | No | No | No | No | No |
| [App event triggers through the app hook](/docs/commands#app-event-triggers-app-hook) | Yes | Yes | Yes | Yes | No |
| [Call and SMS simulation](/docs/commands#navigation) | Yes | No | No | No | No |

### System and hardware: desktop and web targets

| Capability and reference | macOS desktop | macOS app | Linux desktop | Web browser |
| --- | --- | --- | --- | --- |
| [Back](/docs/commands#navigation) | Yes | Yes | Yes | No |
| [Home](/docs/commands#navigation) | No | No | Yes | No |
| [Set screen orientation](/docs/commands#navigation) | No | No | No | No |
| [Phone hardware buttons](/docs/commands#navigation) | No | No | No | No |
| [iPhone Action Button](/docs/commands#navigation) | No | No | No | No |
| [Shake](/docs/commands#navigation) | No | No | No | No |
| [Lock screen](/docs/commands#navigation) | No | No | No | No |
| [Foldable pose](/docs/commands#navigation) | No | No | No | No |
| [TV remote keys](/docs/commands#tv-targets) | No | No | No | No |
| [System and app settings helpers](/docs/commands#settings-helpers) | Set only; no reads | No | No | No |
| [Clipboard read and write](/docs/commands#clipboard) | Yes | No | Yes | No |
| [App Group file pull (iOS)](/docs/commands#app-group-file-pull-ios) | No | No | No | No |
| [Push notification simulation](/docs/commands#push-notification-simulation) | No | No | No | No |
| [Add a photo to the gallery](/docs/commands#photo-gallery) | No | No | No | No |
| [Play audio through the microphone](/docs/commands#voice-input-on-ios-simulator) | No | No | No | No |
| [App event triggers through the app hook](/docs/commands#app-event-triggers-app-hook) | Yes | Yes | No | No |
| [Call and SMS simulation](/docs/commands#navigation) | No | No | No | No |

### System and hardware: hosted provider sessions

| Capability and reference | BrowserStack Android / TestMu AI Android | BrowserStack iOS / TestMu AI iOS | AWS Device Farm Android | AWS Device Farm iOS | Limrun iOS | Limrun Android | Revyl iOS | Revyl Android | ADC | Expo Simulators | run.cloud | Simlock pools |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [Back](/docs/commands#navigation) | Yes | Yes | Yes | Yes | Yes | Yes | No | Yes | unverified | unverified | unverified | unverified |
| [Home](/docs/commands#navigation) | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | unverified | unverified | unverified | unverified |
| [Set screen orientation](/docs/commands#navigation) | Set only; unlock unsupported | Set only; unlock unsupported | Set only; unlock unsupported | Set only; unlock unsupported | Set only; unlock unsupported | Yes | Portrait and landscape-left only; unlock unsupported | Set only; unlock unsupported | unverified | unverified | unverified | unverified |
| [Phone hardware buttons](/docs/commands#navigation) | Yes | Yes | Yes | Yes | No | Yes | No | No | unverified | unverified | unverified | unverified |
| [iPhone Action Button](/docs/commands#navigation) | No | No | No | No | Models with an Action Button only | No | No | No | unverified | unverified | unverified | unverified |
| [Shake](/docs/commands#navigation) | No | No | No | No | No | No | No | No | unverified | unverified | unverified | unverified |
| [Lock screen](/docs/commands#navigation) | No | No | No | No | Yes | No | No | No | unverified | unverified | unverified | unverified |
| [Foldable pose](/docs/commands#navigation) | No | No | No | No | No | No | No | No | No (per plugin docs) | No (per plugin docs) | No (per plugin docs) | unverified (depends on the pool’s model) |
| [TV remote keys](/docs/commands#tv-targets) | No | No | No | No | No | No | No | No | unverified | unverified | unverified | unverified |
| [System and app settings helpers](/docs/commands#settings-helpers) | No | No | No | No | As on the iOS Simulator, except time zone and reset keychain | As on the Android Emulator, except the Do Not Disturb read | Appearance, location coordinates, permission, clear app state, and reset keychain; no reads | Appearance, location coordinates, permission, and clear app state; no reads | Location on and off, appearance, locale, and permission for the session app; location coordinates are unavailable (per plugin docs) | unverified | Refused by its plugin (per plugin docs) | unverified |
| [Clipboard read and write](/docs/commands#clipboard) | Yes | Yes | Yes | Yes | Yes | Write only with `cmd clipboard` | No | No | Refused on Android 16 (per plugin docs) | unverified | Yes (per plugin docs) | unverified |
| [App Group file pull (iOS)](/docs/commands#app-group-file-pull-ios) | No | No | No | No | Yes | No | No | No | unverified | unverified | unverified | unverified |
| [Push notification simulation](/docs/commands#push-notification-simulation) | No | No | No | No | Yes | Yes | No | No | Supported by the plugin via Android broadcasts; unverified live | unverified | unverified | unverified |
| [Add a photo to the gallery](/docs/commands#photo-gallery) | No | No | No | No | Yes | Yes | No | No | unverified | unverified | unverified | unverified |
| [Play audio through the microphone](/docs/commands#voice-input-on-ios-simulator) | No | No | No | No | No | No | No | No | unverified | unverified | unverified | unverified |
| [App event triggers through the app hook](/docs/commands#app-event-triggers-app-hook) | Yes | Yes | Yes | Yes | Yes | Yes | No | No | unverified | unverified | unverified | unverified |
| [Call and SMS simulation](/docs/commands#navigation) | No | No | No | No | No | No | No | No | unverified | unverified | unverified | unverified |

What a **Yes** does not claim:

- **Phone hardware buttons**: Each button is a separate operation; a target that answers the row still refuses buttons it does not model.
- **Lock screen**: Unlock refuses a lock that asks for a PIN, pattern, password, or passcode.
- **System and app settings helpers**: Each helper admits on its own, and a target may run only a subset of the helpers.
- **Clipboard read and write**: Android reads require the active agent-device test IME with clipboard support. Writes require a build that implements `cmd clipboard`.
- **Add a photo to the gallery**: Android needs version 11 or newer, with the main user in the foreground.
- **Play audio through the microphone**: Needs a Mac, a local iOS Simulator, and a test app opened with `--voice`.

## Capabilities that are not per-device commands

These come with the tool rather than with a target, so no column above decides them.

| Capability | What it needs | Where it is documented |
| --- | --- | --- |
| React component tree, inspect, and errors | Needs a React Native or Expo development build that registers the React DevTools backend, reachable through the app Metro dev server. No React DevTools window may be connected. | [React component tree, inspect, and errors](/docs/debugging-profiling#react-native-components) |
| React render profiling | Needs a development build of React Native 0.74 or later and its Metro dev server. Verified on Android emulators and iOS simulators, and over `proxy` and remote bridge sessions. | [React render profiling](/docs/debugging-profiling#react-native-performance-profiling) |
| JavaScript heap and profiles through CDP | Needs a Metro CDP target, so it applies to React Native and Expo apps. It runs a pinned npm helper on the agent host, and the first run may download it. | [JavaScript heap and profiles through CDP](/docs/debugging-profiling#react-native-js-memory-through-cdp) |
| Crash symbolication | Apple crash artifacts only (`.ips`, `.crash`, or log style), symbolicated against local `.dSYM` bundles with `atos`. Android Java and R8 mapping, and native `ndk-stack` output, are out of scope. | [Crash symbolication](/docs/debugging-profiling#crash-symbolication) |
| Native profiles and traces | Use `perf cpu profile` for Apple xctrace or Android simpleperf profiles, and `perf trace` for supported Apple xctrace or Android Perfetto captures; both need a supported app session. The separate `trace` command captures session diagnostic logs. | [Native profiles and traces](/docs/commands#tracing) |
| .ad replay scripts and the replay test runner | Runs supported `.ad` actions subject to target support and replay restrictions. Some resource operations are unavailable inside bounded replay even when they work standalone. | [.ad replay scripts and the replay test runner](/docs/replay-e2e#run-replay) |
| Batched command runs | Runs registry-approved batch commands serially in one session. Target admission still applies, and lifecycle and resource restrictions can reject operations that work standalone. | [Batched command runs](/docs/batching#run-a-batch-from-the-cli) |
| Maestro flow import and .ad export | Runs a documented subset of Maestro YAML on iOS and Android only. Exports compatible `.ad` actions to Maestro YAML; unsupported actions and selector shapes fail with source context, and semantic differences produce warnings. | [Maestro flow import and .ad export](/docs/run-maestro-flows#supported-subset) |
| MCP server | One `agent-device mcp` server per daemon exposes the device commands that mark themselves MCP-exposed, including provider sessions already connected on that daemon. | [MCP server](/docs/agent-setup#mcp-server) |
| Typed Node.js API | The typed client exposes device and session operations through domain methods and `client.command`. Daemon-backed methods share CLI command semantics and target restrictions; the client does not expose every CLI entry point. | [Typed Node.js API](/docs/client-api#command-methods) |
| Named sessions, leases, and parallel runs | Sessions and leases are daemon state, so parallel runs come from separate session names, device allowlists, and worktrees rather than from the target. Two worktrees can drive two platforms from one checkout. | [Named sessions, leases, and parallel runs](/docs/sessions#drive-two-platforms-from-one-checkout) |
| Remote daemon and device host | A `proxy` between the agent machine and the device host forwards the same daemon surface, so the device rows above apply across it. Provider clouds need no proxy. | [Remote daemon and device host](/docs/remote-proxy#what-the-proxy-exposes) |
| Hosted device providers | BrowserStack, AWS Device Farm, TestMu AI, Limrun, and Revyl appear as their own columns above. Provider artifact lookup after `close` works for the three WebDriver providers. For a session `connect revyl` rents on the public Revyl backend, the Revyl lookup returns the session page, live while it runs and with its recording after `close`. Limrun keeps no artifacts. | [Hosted device providers](/docs/device-clouds#compare-providers) |
| Native, React Native, Expo, and Flutter apps | Native and Flutter apps use the interactions and accessibility data exposed by their target. React Native and Expo development builds can additionally expose React component inspection, render profiling, and Metro CDP tools when their documented prerequisites are met. | [Native, React Native, Expo, and Flutter apps](/docs/introduction#what-you-can-use-it-for) |

