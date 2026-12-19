---
title: Debugging and profiling
---

When UI automation is not enough, use these commands to collect runtime evidence from the app or device.

## What you can capture

- Session app logs for targeted debugging windows
- Network inspection from recent HTTP(s) entries in app logs via `network dump`
- Audio-level probes for browser media elements and host-rendered simulator/emulator audio
- Focused performance evidence with `perf frames`, `perf memory`, and native profile reports
- Apple crash symbolication with `debug symbols`
- Screenshots, recordings, and replayable repro flows

## React Native components

To see what React renders behind a screen, read the component tree and inspect a component:

```bash
agent-device react-devtools find ContactRow
agent-device react-devtools inspect @c42
agent-device react-devtools tree @c40 --depth 3
agent-device react-devtools errors
```

`find` and `tree` print `@c` refs. `inspect` shows the owners that rendered a component, its props, state, and hooks, and the errors and warnings it logged while rendering:

```text
@c42 ContactRow key=3
rendered by: ContactList @c40 < MemoDefeatedScenario @c38 < PerfLabScreen @c12
props:
  contact: {id: 3, name: "Ada Lovelace"}
  onSelect: ƒ onSelect() {}
hooks:
  State: false
```

`inspect` also takes a component name when only one mounted component has it. `errors` lists the components that logged console errors or warnings while rendering, with the messages; on older React Native versions, such as 0.74 and 0.76, it notes that the list can be incomplete. Refs change when a component remounts or the app reloads.

When a screen shows a wrong or missing value, inspect the screen component before you change code. Its state or props hold the value it received, such as the API response as the app parsed it. `inspect` fetches up to eight nested objects or arrays one level deeper, so a value like `price: {amount: 3950, currency: "USD"}` prints in full. A `curl` from your machine can get a different response than the app, for example when the server varies by user agent or auth.

These commands use the same connection as profiling, described below. If a React DevTools window is connected to the app, close it and reload the app first.

## React Native performance profiling

To find out why an interaction renders slowly, record a React profile around it:

```bash
agent-device react-devtools profile start
agent-device fill 'id="catalog-search"' "tart" --delay-ms 100
agent-device react-devtools profile stop
```

`profile stop` saves the recording and prints a short diagnosis: how many commits React made, how long they took, how many went over the 16 ms frame budget (when any did), and the problems it found, worst first. If changed-prop inspection is interrupted after collection, you can still read the saved recording with `profile report` and `profile commit`. Each finding names a component, shows the evidence, and suggests a fix:

```text
React profile 8.3s: 8 commits, 1303ms rendering, 8 over 16ms (worst #6 188ms)
1. memo-defeated ContactRow: memo bypassed on 480/480 updates; new highlight (object) 480x, onSelect (function) 480x from ContactList -> wrap those props in useCallback/useMemo in ContactList
```

| Finding | Meaning |
| --- | --- |
| `slow-render` | The component's own render is expensive. |
| `memo-defeated` | A memoized component often re-renders because props change identity. |
| `parent-cascade` | The component often re-renders with unchanged props, state, and context when its owner renders. |
| `context-cascade` | Most of the component's renders come from context changes. |
| `effect-chain` | The component triggers a follow-up commit right after rendering, likely state set in an effect. |
| `render-storm` | One component commits many times per second. |
| `eager-mount` | Hundreds of instances of one component mount in a single commit. |
| `slow-commit` | A commit took three frames or more, and other findings leave most of it unexplained. |

To dig into a finding, use the saved profile:

```bash
agent-device react-devtools profile report ContactRow
agent-device react-devtools profile commit 6
agent-device react-devtools profile report
agent-device react-devtools profile commit
```

In commit JSON, `workMs` sums each fiber's own render time, including work spread across sibling subtrees. The summary adds these totals into `renderMs` and uses them to identify slow commits. `durationMs` records the duration of the largest updated subtree.

Without an argument, `report` lists components by self time with why they rendered, and `commit` lists the commits in order.

Profiling works with development builds of React Native 0.74 and later, including Expo, and is verified on Android emulators and iOS simulators. It connects to the app through the Metro dev server, so the app, Metro config, and Babel config need no changes. If several apps use the same dev server, pass `--app <bundle-id>`. If one app runs on several devices connected to the same dev server, pass `--metro-device <name>` with a device name the error lists. The dev server is the one the session is bound to. Without a binding, it is the address an iOS simulator app opened with plain `open` on a local device reports itself, such as an app served from a non-default port, then `localhost:8081`. If the dev server is none of those, pass `--metro-port` and `--metro-host`.

Development builds render slower than release builds. Compare profiles of the same interaction before and after a change rather than reading the numbers as absolute.

Component inspection and profiling also work through `agent-device proxy` and on remote bridge sessions, where they use the Metro server next to the agent: the session's binding from `metro prepare`, or `--metro-host`/`--metro-port`. Metro accepts the debugger connection only from its own machine, so the bridge or `metroPublicBaseUrl` cannot carry it.

For React Native apps, overlays, Metro/Fast Refresh blockers, and routing to profiling or debugging evidence, start with `agent-device help react-native`. For slow-flow investigations, combine `help react-devtools` for the React profile with `help debugging` for log markers, network/audio evidence, traces, and perf samples.

React Native warning and error overlays come from the app. Treat them as findings or blockers: capture them, run `agent-device react-native dismiss-overlay` when the overlay is unrelated, then re-snapshot and report the overlay.

For permission prompts and other alerts already on screen, see [Wait and alerts](/docs/commands#wait-and-alerts).

## React Native JS memory through CDP

Use `cdp` when a React Native or Expo app exposes a Metro CDP target and you need JavaScript heap usage, heap snapshots, allocation hotspots, retained-object diffs, retaining paths, or a small runtime eval to confirm JS state.

```bash
agent-device cdp target list --url http://127.0.0.1:8081
agent-device cdp target select <target-id>
agent-device cdp memory usage sample --label baseline --gc
agent-device cdp memory snapshot capture --name baseline --gc
agent-device cdp memory snapshot diff --base ms_1 --compare ms_2 --limit 10
agent-device cdp memory snapshot leak-triplet --baseline ms_1 --action ms_2 --cleanup ms_3 --limit 10
agent-device cdp memory snapshot retainers --snapshot ms_3 --id <node-id> --depth 8 --limit 10
```

- `cdp` runs a pinned CDP helper through npm. The first run may download the package; later runs reuse the npm cache.
- Every argument after `cdp` is passed to the CDP helper. Put `agent-device` global flags before `cdp` when you need the outer CLI to consume them.
- When an iOS simulator app opened with plain `open` on a local device reports its dev server, `target list` without `--url` looks there instead of scanning the default ports. `cdp` takes `--url` only; `--metro-host` and `--metro-port` do not apply.
- In remote bridge sessions, run `connect` first and omit `--url` for `target list` or `target select`; `agent-device` derives the Metro CDP URL from the prepared remote runtime.
- Start with `memory usage sample --gc` for a quick JS heap growth signal. Use snapshot diff and `leak-triplet` for proof that objects stayed retained after cleanup.
- `cdp` has no single leak-report command. Build one from `memory usage diff`, `memory snapshot diff`, `memory snapshot leak-triplet`, and `memory snapshot retainers`.
- Keep raw heap snapshots and allocation exports as artifacts. Summarize heap deltas, top retained classes/shapes, leak-triplet rows that stayed high after cleanup, and shortest useful retaining paths.
- React Native/Hermes supports only part of browser CDP. If a method is unsupported, keep the selected target and fall back to heap usage samples plus heap snapshots.
- Prefer `perf cpu`, `trace`, `network`, `logs`, and `react-devtools` over `cdp profile cpu`, `trace`, `network`, and `console`.
- Use `perf memory sample` and `perf memory snapshot` for native/process memory. Use `cdp` only for JavaScript heap evidence.

## Capture a clean repro window

```bash
agent-device open MyApp --platform ios
agent-device logs clear --restart
agent-device logs mark "before repro"
agent-device press 'id="submit"'
agent-device network dump 25 --include headers
agent-device perf frames --json
agent-device perf memory sample --json
agent-device logs path
```

This flow gives you logs, recent network activity, and a quick metrics sample from the active app session, starting from an empty log.

`open` prints `Session state: <path>`. That directory holds the run's request diagnostics and Apple runner output; `logs path` names the app log. See [Find a session's logs and artifacts](/docs/sessions#find-a-sessions-logs-and-artifacts).

When a command fails and stderr is not a terminal, such as when an agent or a script reads it, stderr starts and ends with the same summary line, so the error stays visible when you keep only the first or the last line of output. Live progress and `--debug` output can print before the first copy, so `tail -1` or `--json` is the reliable way to read the error:

```text
Error (COMMAND_FAILED): tap @e12: runner did not answer within 10s. May have reached the device. Next: Run snapshot to check the screen before you retry. Read the diagnostics log for the failing step.
Log: /Users/me/.agent-device/sessions/<session>/request-records/<record-id>.ndjson
Error (COMMAND_FAILED): tap @e12: runner did not answer within 10s. May have reached the device. Next: Run snapshot to check the screen before you retry. Read the diagnostics log for the failing step.
```

In a terminal, the error prints once, as separate lines, with the log path last. Setup and top-up links are clickable and underlined when colors are on. `NO_COLOR` turns the styling off, even when `FORCE_COLOR` is set:

```text

Error: tap @e12: runner did not answer within 10s.
Code: COMMAND_FAILED
May have reached the device.
Next: Run snapshot to check the screen before you retry.
  Read the diagnostics log for the failing step.
Log: /Users/me/.agent-device/sessions/<session>/request-records/<record-id>.ndjson
```

When agent-device knows whether the action reached the device, the summary says so. `May have reached the device` means the action can already have run, so check the screen before you retry it. `Not dispatched` means a retry is safe. A summary with neither does not prove that the action did not run. `Next` is the step to take. The `Log` line names the failing request's diagnostics file.

Use `--json` to inspect `error.details.stderr` when it is present. Diagnostic stderr is secret-redacted and retains up to 8,192 characters; longer output keeps its beginning and end with a truncation marker between them. Recovery hints (`error.hint`) are secret-redacted too and keep up to 8,192 characters, with a truncation marker beyond that. Other diagnostic strings remain limited to 400 characters. Compact retry summaries may retain less output.

When a command fails against a remote daemon, the `Log:` path is always on your machine:
agent-device downloads the failing request's record over the same base URL and token into
`<state-dir>/remote-diagnostics/<session>/requests/<record-id>.ndjson`, so a CI job can keep it as a build
artifact. If the download fails, the line reads `Log: unavailable` with the remote daemon, the
record id, and the reason.

On iOS simulators, `logs` scope by bundle id and the resolved app executable. For launch-time stdout/stderr, capture the direct app launch console instead of starting raw `simctl` streams:

```bash
agent-device open MyApp --platform ios --relaunch --launch-console ./artifacts/app.console.log
```

`--launch-console` is only for direct app launches on local or Limrun iOS simulators, not URL opens.

## Crash symbolication

Pick the tool for what you need:

| Need                                                                          | Use             |
| ----------------------------------------------------------------------------- | --------------- |
| Lead-up timeline before a failure                                             | `logs`          |
| Failing frame from `crash.ips`/`crash.log` plus matching dSYM/build directory | `debug symbols` |
| Live state, breakpoints, variables, memory, or stepping                       | Xcode/LLDB      |

Use `debug symbols` when you already have an Apple crash artifact and local dSYMs and need the failing code path, not a full log dump:

```bash
agent-device debug symbols --artifact crash.log --dsym MyApp.dSYM --out crash-symbolicated.log
agent-device debug symbols --artifact crash.ips --search-path ./build --out crash-symbolicated.ips
```

The command supports Apple `.ips`, `.crash`, and log-style crash artifacts that contain Binary Images or IPS `usedImages`. It matches UUIDs from the crash artifact against `dwarfdump --uuid` output from `.dSYM` bundles, runs `atos`, writes a symbolicated artifact, and prints only the output path plus a compact crash report: app/thread, exception or termination, top symbolicated frames, and the first actionable frame finding. The full symbolicated artifact stays on disk, so agent context stays small.

`debug` covers symbolication only. Use `logs` for app logs, `network` for HTTP evidence, `perf` for performance samples, `record`/`trace` for media and traces, and `react-devtools` for React Native components and performance profiling. `debug symbols` does not handle Android Java/R8 `mapping.txt` or native `ndk-stack`/`addr2line` symbolication; capture Android crash evidence with `logs` and symbolicate it with other tools.

## Core commands

### Logs

```bash
agent-device logs start
agent-device logs stop
agent-device logs clear --restart
agent-device logs path
agent-device logs doctor
agent-device logs mark "before submit"
```

- Logging is off by default; turn it on only for focused debugging windows.
- Prefer `logs clear --restart` for clean repro loops.

#### Search app logs with grep

Run `logs path` to get the log file, then `grep` that path so only matching lines enter agent context:

```bash
# Prints this session's app log path
LOG="$(agent-device logs path)"

# -n adds line numbers; -E allows | without escaping
grep -n "Error\|Exception\|Fatal" "$LOG"
grep -n -E "Error|Exception|Fatal|crash" "$LOG"
grep -n -E "agent-device.*mark|before submit" "$LOG"

# Last 50 lines only
tail -50 "$LOG"
```

- The file is on the daemon's machine. When the daemon is remote, use [`logs read`](#read-app-logs-through-the-daemon) instead.
- Prefer targeted patterns (such as `Error`, `Exception`, or your own log tags) over reading the whole file.
- `logs mark "before submit"` writes a line prefixed with `[agent-device][mark][...]`, so grep for `agent-device.*mark` to find your timing markers.

#### Read app logs through the daemon

`logs path` names a file on the daemon's machine. When the daemon runs on another machine, or a program consumes the log, page the lines with `logs read`:

```bash
agent-device logs clear --restart --json   # data.cursor marks where this capture starts
agent-device logs read 100 <cursor> --json
```

- `logs start`, `logs clear`, and `logs mark` include `cursor` when the app-log file can be read. Reading from a returned cursor starts after that position. `logs mark` applies `AGENT_DEVICE_APP_LOG_REDACT_PATTERNS` before writing.
- Each page returns up to `limit` entries (default 100, at most 500), capped at 256 KiB of serialized JSON entries and 512 KiB of raw file scanned per call, oldest first, with `endCursor` to resume from. `nextCursor` is present when more log data follows (including when a scan budget stops across blank or very long lines).
- Each entry has `kind` and `raw`. A `log` entry also has `timestamp`, `nativeLevel`, `pid`, and `message`, `level` when the native level maps to one, `process` on Apple platforms, and `source` when the line names one; a `mark` entry is a `logs mark` line; a `raw` entry is a line in no parsed format, such as stream preamble or the later lines of a stack trace. A line longer than 8 KiB is cut and flagged `clipped`.
- `source` is the subsystem and category on Apple platforms and the tag on Android. Filter on it rather than on `level`: the OS logs errors of its own under the app's process.
- App logs are scoped to each session lifetime, so closing and reopening a session name starts with a fresh log. Cursors survive rotation within that lifetime; a cursor from before `logs clear`, from an earlier session lifetime, or older than the retained files fails with `details.reason: "APP_LOG_CURSOR_EXPIRED"` and `details.earliestCursor`.
- `logs read` starts and stops nothing, and reads a stopped stream's log. A short line the stream is still writing appears once it is complete.

### Network inspection

```bash
agent-device network dump 25
agent-device network dump 25 --include headers
agent-device network dump 25 --include all
```

- `network dump` reads recent HTTP(S) entries from one of three sources. On a Limrun session connected with `--provider-network-logs`, it reads the live tunnel capture. On other app and device sessions, and on a Limrun session without a live capture, it parses the session app log. On web sessions, it reads the managed `agent-browser` request history.
- When the source is the app log, results depend on what the app writes to the platform log.
- `AGENT_DEVICE_APP_LOG_REDACT_PATTERNS` redacts secrets in log lines as they are written. A dump also redacts the raw line it returns and the URL, header, and body values decoded from those lines, in the live window and in history, including spellings hidden by escapes. With an invalid pattern, the dump scans no app-log window and reads no log history, and one note says so.
- On Android, results include logcat timestamps, and status and duration can be filled in from adjacent GIBSDK packet lines when the URL is logged separately. Log streaming reattaches to the app's new process after a restart.
- On iOS simulators, logs stream from inside the simulator, and `network dump` reads recent simulator log history when the live window is sparse. History reads only the processes under the app's own install path, so another installed app adds nothing, even one with the same executable name or an overlapping bundle id. Two installs of a byte-identical binary are not told apart. If the install path cannot be read, history is skipped and a note says so. History keeps the newest lines within the scan limit. `AGENT_DEVICE_APP_LOG_REDACT_PATTERNS` applies to history too. With an invalid pattern, history is skipped and a note says so.
- On iOS, an entry from simulator history takes its status and duration from the system's task summary when the log holds one. The system log has no request method or body, so those fields stay empty unless the app logs them.
- On iOS, `network dump` can return zero entries for real traffic when the app does not log request metadata to Unified Logging. The response notes tell an empty repro window apart from a log window with no network lines. Unified Logging holds no response bodies unless the app logs them, so the note on an empty dump points a React Native app to `react-devtools inspect` for the value a screen received. When the simulator log history does not answer within 4 seconds, the dump covers the live session log only and says so in a note.
- On iOS, the system logs a request URL only when it opens a connection. Requests that reuse a keep-alive connection are reported against that connection's origin with `pathUnavailable: true`, their status, and timing. Requests whose connection opened before the scanned window are only counted in `unnamedRequests`. Treat an endpoint missing from an iOS dump as unproven, not as never called.
- On web, request and response bodies are not available; use `agent-browser` HAR capture directly when you need them.
- On BrowserStack, AWS Device Farm, and TestMu AI sessions, `network dump` refuses with `UNSUPPORTED_OPERATION` and `details.reason: "network-capture-post-session"`. Those providers own the network path, so the session has no live source to read. Where the provider records traffic at all, it publishes the report on its own dashboard after its session ends. Limrun keeps live `network dump`. See [Device clouds](/docs/device-clouds).
- For the alias and scan limits, see [Media and logs](/docs/commands#media-and-logs).

### Audio probes

```bash
agent-device audio probe start 10 1000 --platform web
agent-device audio probe status --platform web
agent-device audio probe stop --platform web
agent-device audio probe start 10 1000 --platform macos
agent-device audio probe start 10 1000 --platform ios
agent-device audio probe start 10 1000 --platform android
```

- `audio probe start [durationSeconds] [bucketMs]` samples live audio while the session keeps running and reports compact `rmsDbfs` and `peakDbfs` buckets. The first timing positional is seconds; the second is milliseconds.
- On web, the probe samples HTML media elements through Web Audio. URL-backed media may be routed through the probe `AudioContext` while observed.
- On macOS hosts, the probe samples host system audio through ScreenCaptureKit for macOS sessions, iOS simulators, and Android emulators. The sampler belongs to the `@agent-device/macos` plugin, so every one of those sessions needs it installed — see [Installation](/docs/installation#macos-desktop-notes). Without it, the probe answers `UNSUPPORTED_PLATFORM` with `error.details.reason: plugin-not-installed`, the package name, and the install command. It requires Screen Recording permission and is system-audio evidence, not app-instrumented audio. Physical iOS and Android devices are not supported.
- Use `status` to poll partial buckets during a 10-20 second observation window, and `stop` to end the probe early.

### Performance snapshots

```bash
agent-device perf frames --json
agent-device perf memory sample --json
agent-device perf memory snapshot --kind android-hprof --out app.hprof
agent-device perf memory snapshot --kind memgraph --out app.memgraph
agent-device perf cpu profile start --kind xctrace --template "Time Profiler" --out app.trace
agent-device perf cpu profile stop --kind xctrace --out app.trace
agent-device perf cpu profile report --kind xctrace --out app-profile.json
agent-device perf cpu profile start --kind simpleperf --out cpu.perf.data
agent-device perf cpu profile stop --kind simpleperf --out cpu.perf.data
agent-device perf cpu profile report --kind simpleperf --out cpu-report.json
agent-device perf trace start --kind perfetto --out app.perfetto-trace
agent-device perf trace stop --kind perfetto --out app.perfetto-trace
```

Keep the saved Simpleperf profile at its stop output path until you generate the report.

- Name a `frames`, `memory`, `cpu`, or `trace` area. Bare `perf`, `perf sample`, `perf metrics`, and `metrics` fail with an error that names the replacement.
- `perf frames` returns a focused frame/jank-health payload.
- `perf memory sample` returns a compact memory-only payload. Prefer it over raw `dumpsys`/`leaks` output for a first pass: arrays stay bounded and the top consumers are listed compactly.
- Example sample shape: `{"metrics":{"memory":{"available":true,"totalPssKb":562958,"totalRssKb":570304,"topConsumers":[{"name":"Dalvik Heap","pssKb":213456}]}}}`.
- `perf memory snapshot` escalates to file artifacts. Android supports Java HPROF capture for active app processes when the build/device allows heap dumping. Local iOS simulator and macOS app sessions support memgraph capture. On physical iOS devices, memgraph capture reports unavailable with a hint. Limrun iOS supports `--kind memory-report`, its default there: a text file with the `leaks`, `heap -s`, and `vmmap --summary` reports of the app process. It is not a memgraph file.
- Heap and memgraph artifacts are returned as paths plus compact metadata. Example default output: `Memory artifact (android-hprof): /tmp/app.hprof (42MB)`. They are not printed or embedded in JSON by default. Native allocation tracing (heapprofd) is not supported.
- `perf cpu profile ... --kind xctrace` collects an Apple native `.trace`; `report` aggregates every run, returns at most ten weighted top functions in JSON, and prints five. `perf trace ... --kind xctrace` keeps trace data as an artifact.
- For a remote CPU profile report, use the session’s stopped capture. Supply an existing host trace path only when you run the report locally.
- On local iOS simulators and macOS, process sampling and captures target the resolved app executable. Other running copies with the same executable name are excluded, including copies installed on another simulator. On Limrun iOS, memory samples and reports select the session app by bundle ID.
- Android native profiling uses `perf cpu profile ... --kind simpleperf`; its report likewise returns at most ten top functions and prints five. Android native trace capture uses `perf trace ... --kind perfetto`. These commands require an active Android app session and return artifact paths/summaries instead of dumping profile or trace contents. Simpleperf records only debuggable apps or apps profileable from shell, with `--app <package>`. For any other app, start fails with `COMMAND_FAILED` and a hint to use a debuggable or profileable build.
- Use the compact result as evidence. For example, a successful Perfetto stop may return `state: "stopped"`, `outPath: "/tmp/app.perfetto-trace"`, `sizeBytes: 5392410`, and `method: "adb-shell-perfetto"` while the 5.3 MB raw trace remains on disk as the artifact.
- Memory and Android frame-health availability depend on platform and whether the active session is bound to an app/package. HarmonyOS reports process RSS through HDC; CPU profiling, frame sampling, and memory-snapshot artifacts remain unavailable on the public HDC surface.
- `open` returns app startup duration as `startup`.
- On Android and supported Apple targets, use `metrics.fps.droppedFramePercent` for the health check and `metrics.fps.worstWindows` to line up jank clusters with logs, network activity, or recent actions.
- Android frame health comes from `dumpsys gfxinfo <package> framestats` and memory from `dumpsys meminfo <package>`. Apple frame health comes from the xctrace Animation Hitches template, and memory from process RSS. Memory values are in kilobytes. Limrun iOS reports the physical footprint in bytes as `footprintBytes` and `peakFootprintBytes`. Footprint is the figure Xcode's memory gauge shows; it is not RSS, so do not compare it with local simulator samples.
- `metrics.fps.refreshRateHz` and `frameDeadlineMs` describe the display the frame deadlines are measured against. Android reads the active rate from `dumpsys display` and omits both fields when the dump names several rates or the sampled frame intervals disagree with it. gfxinfo counts a frame as dropped when it misses its own vsync deadline, so a 30 Hz display allows about 33 ms per frame and a 60 Hz display about 17 ms. Apple devices report the display's maximum refresh rate from the xctrace trace. `droppedFramePercent` is dropped frames divided by rendered frames in the window, not a rate against a fixed 60 Hz budget.
- Android frame health resets after each successful `perf frames` read and after `open <app>`. For a focused window, run `perf frames`, perform the interaction, then run `perf frames` again.
- On physical iOS devices, `perf frames` records a short xctrace sample. Keep the device unlocked and connected, with the app in the foreground.
- After an Android URL or deep-link `open`, including Expo Go and dev-client shells, agent-device tries to detect the foreground package. If the session still has no package, package-bound metrics stay unavailable until you run `open <app>`.
- The Simpleperf report artifact keeps up to 50 parsed rows.
- Without `--json`, each perf area prints a compact summary.
- When a device cannot run a perf form, the command fails with `UNSUPPORTED_OPERATION`. If its platform or provider lacks the form, the hint and `details.supportedOn` name the device groups that run it, for example `local Android` or `Limrun Android`.

## Where to go deeper

- Full command reference: [Commands](/docs/commands)
- Node.js observability APIs: [Node.js API](/docs/client-api)
- Session behavior and lifecycle: [Sessions](/docs/sessions)
