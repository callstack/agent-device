import {
  MACOS_PLATFORM_PLUGIN_DECLARATION,
  pluginInstallCommand,
} from '@agent-device/contracts/plugin-installation';

export const WAIT_FAILURE_CONTRACT = `Wait failure contract:
  Read --json error.details.reason.
  wait_target_absent: readable capture, no match.
  wait_target_present: absence timeout; details.matches/firstMatch.
  predicate_failed: no valid absence capture; observation/diagnostic kept.
  wait_capture_stalled: no readable capture by deadline -- retriable.
  wait_deadline_exceeded: later capture exhausted budget after a readable one.
  wait_readiness_exhausted: readiness deadline; details.readinessPhase -- retriable.
  wait_runner_restart_exhausted: restart deadline -- retriable.
  wait_landmark_identity_mismatch: replay guard: selector matched, recorded identity differed.
  wait_stable_timeout: no stable UI -- not absence.
`;

export const manualQaHelpTopics = {
  'manual-qa': {
    summary: 'Follow manual test scripts with exact interactions and verification',
    body: `agent-device help manual-qa

Use this when asked to follow a manual QA script, test case, checklist, acceptance flow, or user-provided instructions.

Contract:
  Execute the script. Do not explore unrelated screens, read app source, invent missing requirements, or broaden scope.
  Stop and report ambiguity when a required target or expected result is not visible after the documented recovery steps.

Loop:
  1. Open the requested app; use --relaunch only when the script needs fresh state.
  2. Run snapshot -i to get current refs for the next step.
  3. Run press/fill/click/longpress <ref-or-selector> --settle for each mutating step.
  4. Treat a settled:true diff as the next observation. Do not add wait stable or another snapshot when the diff already shows the next target or expected result.
  5. If --settle prints not settled, follow its hint before the next ref-based action.
  6. Verify named expectations with wait text/selector/absent, get, is, find text "..." exists, or the settled diff. Bare find clicks. A bare screenshot/snapshot is not verification for a named expectation. For text that must appear elsewhere on screen, use wait text: it skips what was typed.
  7. Close the session when the script ends. Plain close stops a local simulator or emulator this session's open booted unless daemon policy denies device-shutdown; inspect warnings for a local device kept running. When the emulator process its own open launched is gone or cannot be verified, or the session's first open selected a stopped Apple simulator that something else booted before that open's own boot step (boot-owner-unverified), plain close leaves the device running and reports why. A device that was already running when the session first opened it, and that the session has not since booted, keeps running on plain close without a boot-ownership warning; a reopen of the same device keeps an earlier boot-ownership warning until a later open of the session records that it booted the simulator, and a reopen that selects a different device clears it.

Command shapes:
  agent-device open com.example.app --relaunch
  agent-device open https://example.com/deep-link
  agent-device snapshot -i
  agent-device press @e12 --settle
  agent-device press 'label="Follow"' --settle
  agent-device fill @e13 "qa@example.com" --settle
  agent-device wait text "Order placed" 3000
  agent-device wait absent 'label="Loading..."' 3000
  agent-device close
  --relaunch forces fresh app state; a deep link/URL open does not need it. Labels with an apostrophe or quote (label="Don't leave") are shell-quoting hazards: prefer the @ref from the latest snapshot/settle output over quoting the literal label.

Targets:
  Prefer refs from the latest snapshot -i or settled diff. Use durable selectors when the label/id is known: label="Search", id="submit", role=button label="Follow". If label text matches both a field and its caption, target the field with label="Email" editable=true.
  For text fields, use fill <target> <text> --settle to replace the field value; use type only to append to an already-focused field.
  Do not use placeholders such as @ref, @eN, <button>, or <selector> in a final command plan. If the ref is unknown, first run snapshot -i.
  Coordinates are fallback-only after refs/selectors fail or accessibility omits the target; use screenshot or snapshot -i --json to choose a visible center point.

Recovery:
  Network/typeahead result missing: wait text "Expected result" or wait <selector>.
  A target that should be gone/disappear: use wait absent <selector>; wait exists ... is rejected in favor of the plain selector wait.
  Keyboard visible over the next target: a tap point under a measured keyboard frame returns tap_keyboard_occludes_target. Press a visible Hide Keyboard key or the app's dismissal control. In apps that support drag dismissal, use gesture pan from inside the scrollable content. Use keyboard enter only to send Return. Missing keyboard nodes never prove absence. A raw coordinate behind the keys taps anyway and reports a warning.
  Target covered by other visible UI: refused with target_covered. When the occlusion scan identified the covering element, error.details.coveredBy and the hint name it (role, label, rect); the cover is diagnosis only -- never target its ref. Follow the hint's recovery: dismiss or close the cover only when it is dismissible (sheet, dialog, alert); under a persistent bar (tab bar, toolbar, navigation bar, bottom navigation) use a different visible target or inspect with snapshot/screenshot before retrying.
  On iOS 27, a sheet with nested navigation can report two empty floating toolbar containers. A focused editable field in the aligned form remains usable even without a navigation bar. When the snapshot links both containers to the same navigation bar and aligned form, their controls remain usable even without focus. If a sibling scroll view makes ownership ambiguous, those other controls stay blocked. A separate overlay at the target point still blocks the action.
  iOS hit test (iPhone and iPad): in an app that fills the screen, a ref or selector press first runs a hit test at its point, so a cover the snapshot missed can also refuse with target_covered, not dispatched. The hint names the cover by label or identifier; an unnamed cover has only its rect. target_receiver_unconfirmed means the check could not tell. If an unnamed target is clipped at a scroll edge, scroll it fully into view first. Take a fresh snapshot -i and retry; if it refuses again, inspect with screenshot. A coordinate press skips this check, so use one only at a point the screenshot shows uncovered. find ... click, guarded replay steps, Maestro replay taps, WebDriver and Revyl cloud sessions, and presses in an app whose window does not fill the screen also skip it, so no hit test looks for a cover there. A hit test that runs can also miss a cover: for a button in a SwiftUI List, an overlay in the same hosting view can take the touch while the press reports success (tested on iOS 26.2 and 27.1 simulators; #5981 reports a missed cover on 27.0; physical devices are untested). A reported success does not prove the effect: take a screenshot and verify that the intended effect happened.
  Sparse or recovered accessibility snapshot: use screenshot as visual truth, leave the bad screen if needed, then retry snapshot -i.
  Non-hittable success hint: verify with the settled diff or snapshot; retarget by a better ref/selector if the UI did not change.

${WAIT_FAILURE_CONTRACT}`,
  },
} as const;

export const debuggingHelpTopics = {
  debugging: {
    summary: 'Targeted failure evidence without dumping stale context',
    body: (coreVersion: string) => `agent-device help debugging

Use this when behavior fails, hangs, times out, throws alerts, or needs runtime evidence.

Logs:
  Keep log windows small. Prefer clear, mark, reproduce, then read:
    agent-device logs clear --restart --json
    agent-device logs mark "before diagnostics retry"
    agent-device press 'id="load-diagnostics"'
    agent-device logs read 100 <cursor> --json
  logs start, logs clear, and logs mark return a cursor when the app-log file can be read. Pass it to logs read to get only the lines written after that command, then pass each page's endCursor to continue. Entries always carry kind (log, mark, raw) and raw; log entries add level, source, and message when parsed. logs read starts and stops nothing.
  Do not cat a full stale log into agent context. When the daemon is local and you want to grep the file directly, run logs path to print the daemon-side file path.
  logs clear --restart is the compact command to clear old logs and start a fresh capture; do not split it into logs stop, logs clear, logs start.
  On iOS simulators, logs scope by bundle id and resolved app executable, so use this instead of raw simctl log stream predicates.
  On iOS physical devices, logs start and logs clear --restart relaunch the session app through devicectl process launch --console so stdout/stderr can be captured; logs start reports relaunched: true. logs stop ends the app.
  On apksim, logs start first writes the lines the running app already logged, then follows the app across relaunches. It mutes the simulator tags that repeat typed text. After an app that agent-device launched crashes, commands and logs doctor name the crash report. After an attached app crashes, interactions return android_apksim_control_unavailable, and agent-device does not name a crash report for that app.
  If the connection to an Android ADC device drops, agent-device connects to the same device again without probing local ADB. Until then logs start fails, and logs doctor succeeds with adbAvailable: false. Wait 5 seconds, then retry. Reconnect to ADC only after the session ended.
  For iOS simulator launch-time stdout/stderr, use --launch-console on the direct app launch:
    agent-device open MyApp --platform ios --relaunch --launch-console ./artifacts/app.console.log
  --launch-console is only for local or Limrun iOS simulator app launches, not URL opens.

Network:
  Use network dump for recent session HTTP traffic. It reads the live Limrun tunnel capture when one runs,
  else the session app log, or the browser request history on web.
    agent-device network dump --include headers
    agent-device network dump 20 --include all
  Use this instead of logs path when the question is request/response metadata.
  On iOS, network dump reads what the app writes to Unified Logging, which holds no response bodies unless the app logs them. To see the response a React Native screen received, read the screen's props and state: help react-devtools.
  network log is a supported alias, but network dump --include headers is the clearest plan form. Do not write network log headers.

Events:
  Use events to read the active session's timeline. Start with a fresh cursor after you close and reopen it.
    agent-device events
    agent-device events 50 100
  Events preserve command names, status, durations, bounded device/app inventory previews, lifecycle outcomes, artifact basenames, and structural action details such as scroll distance/direction, safe refs, and coordinates. User-entered text, clipboard contents, push/event payloads, selector values, free-form flags/messages/paths, and raw unknown command arguments are omitted or replaced with content-free placeholders. --no-record suppresses action.recorded entries, but request start/finish entries still record command, status, and timing.
  Events are best effort: an event over the file cap (AGENT_DEVICE_EVENT_LOG_MAX_BYTES, default 5 MiB) or 16 MiB is dropped. Pending writes are capped per session at 128 events and 16 MiB.
  Drops and write failures emit session_event_log_write_failed without failing the command. Failed entries are not replayed.

Audio:
  Use audio probe when the question is whether a browser page, macOS session, iOS simulator, or Android emulator produced audible output during a short observation window.
    agent-device audio probe start 10 1000 --platform web
    agent-device audio probe status --platform web
    agent-device audio probe stop --platform web
    agent-device audio probe start 10 1000 --platform macos
    agent-device audio probe start 10 1000 --platform ios
    agent-device audio probe start 10 1000 --platform android
  audio probe start uses duration seconds first, then bucket milliseconds. Results are compact rmsDbfs and peakDbfs arrays so agents can correlate audible moments with screenshots, actions, network entries, or frame samples.
  On web, audio probe samples HTML media elements and URL-backed media may be routed through the probe AudioContext while observed.
  On macOS hosts, audio probe samples host system audio through ScreenCaptureKit for macOS sessions, iOS simulators, and Android emulators. The sampler is the macOS plugin's, so every one of those sessions needs it installed: ${pluginInstallCommand(MACOS_PLATFORM_PLUGIN_DECLARATION, coreVersion)}. It requires Screen Recording permission and is system-audio evidence, not app-instrumented audio. Physical iOS and Android devices are not supported.

Crash symbolication:
  Crash routing:
    Use logs when you need the lead-up timeline before a failure.
    Use debug symbols when you have crash.ips/crash.log plus a matching dSYM/build directory and need the failing frame.
    Use Xcode/LLDB when you need live state, breakpoints, variables, memory, or stepping.
  Use debug crashes to list or pull Apple .ips/.crash reports (including Retired/, JetsamEvent, and cpu_resource reports) from a physical iOS device:
    agent-device debug crashes --limit 10 --out ./crashes
    agent-device debug crashes --udid <device-udid> --match JetsamEvent --out ./crashes
  With --out, each report has an outcome: pulled, failed, or not-attempted, with a reason when it was not copied. The command succeeds if at least one report was pulled, so check the outcomes. It fails if it selected reports and pulled none. If --match selects no report, it succeeds and says that there are no matching reports. The time limit ends the pull and keeps the reports already copied.
  Use debug symbols when you already have an Apple crash artifact and local dSYMs and need the failing code path, not a full log dump:
    agent-device debug symbols --artifact crash.log --dsym MyApp.dSYM --out crash-symbolicated.log
    agent-device debug symbols --artifact crash.ips --search-path ./build --out crash-symbolicated.ips
  debug is intentionally narrow. Do not use it for logs, network/audio evidence, performance samples, recordings, traces, or React Native internals.
  Apple support matches crash Binary Images / IPS usedImages UUIDs against dwarfdump --uuid output from .dSYM bundles, then writes a symbolicated artifact path and compact crash report: app/thread, exception or termination, top symbolicated frames, and first-frame finding. This is better than pasting crash logs because it keeps agent context small while preserving the artifact on disk for inspection.
  Android Java/R8 mapping.txt and native ndk-stack/addr2line symbolication are not in this first debug symbols workflow; capture crash evidence with logs and use the Android toolchain externally for now.

Alerts:
  Native and platform dialogs:
    agent-device alert wait 3000
    agent-device alert accept
    agent-device alert dismiss
  Android support is snapshot-derived for runtime permission prompts and native app dialogs. iOS support is runner-derived for XCTest alerts, app-owned modal popups with native blocking markers, Safari page prompts such as "Open this page in …?", and blocking system dialogs. Use cheap alert get for an immediate check; use alert wait <short-ms> only when a prompt may appear after async work.
  If alert reports no alert but a sheet is visible, alert did not recognize it. Press the button by the ref snapshot -i prints (@e3 is an example):
    agent-device snapshot -i
    agent-device press @e3
  ALERT_UNRESOLVED means alert could not finish reading the prompt state or found an app alert, Safari dialog, or dismiss-popup window without actionable controls. Inspect it with screenshot, then snapshot -i. On iOS, a coordinate press can also return ALERT_UNRESOLVED before tapping if the check for a blocking system prompt is inconclusive. Inspect the screen with screenshot before retrying.
  On the Apple XCUITest runner, ALERT_NOT_ACTIVATED means no button was activated (details.dispatched: no). ALERT_DEADLINE_EXCEEDED and ALERT_CONFIRMATION_UNAVAILABLE mean the one activation went out and the dismissal was not confirmed (details.dispatched: unknown, details.reason: alert-window-expired). Run alert get before acting again.
  Do not use settings permission to answer a dialog already on screen. Reserve settings permission for setup/resetting permission state before a flow.

Diagnostics and traces:
  When stderr is not a terminal, a failed command prints one summary line first and again last on stderr: Error (CODE), the message, whether the action reached the device when that is known, and a Next step. Follow the Next step. Live progress and --debug output can print before the first copy; the last line is always the summary. In a terminal, the error prints once as separate lines: a blank line, Error, Code, the dispatch fact when known, Next (each link on its own line), and Log last. An agent that runs the CLI in a terminal should read --json.
  "May have reached the device" means the action can already have run. Run snapshot to check the screen before you retry it. "Not dispatched" means a retry is safe. A summary with neither does not prove the action did not run; check the screen before you retry an action.
  The Log line names the failing request's diagnostics file. Use --json to read hint, logPath, and details.dispatched.
  Use --debug for the raw error details and the daemon log tail.
  Put --json and --debug before the -- separator. After it, the CLI treats them as arguments even when reporting a parse error.
  Use AGENT_DEVICE_EXEC_TRACE=1 when you need host-tool spawn timing without full debug streaming; it flushes the full request diagnostics file on successful requests that spawn host tools.
  Open output includes Session state; JSON also includes runnerLogPath and requestLogPath.
  For open timing under --debug, run open --debug --json and inspect requestLogPath for the open_timing event.
  Session request-records/<record-id>.ndjson holds daemon request diagnostics, one file per request, named by the daemon (a failed command prints its path; each line carries the request id); session runner.log holds Apple runner/xcodebuild output.
  Against a remote daemon the Log path is always local: the failing request's record is fetched to <state-dir>/remote-diagnostics/, and if it cannot be fetched the line reads "Log: unavailable" with the reason instead of a daemon-host path.
  daemon.log is global daemon lifecycle evidence, not the primary per-run log.
  Use trace for low-level session diagnostics around one repro:
    agent-device trace start ./traces/diagnostics.trace
    agent-device press 'id="load-diagnostics"'
    agent-device trace stop ./traces/diagnostics.trace
  The trace path is positional. Do not use --path for trace start or trace stop.
  Use perf xctrace only for Apple native CPU/profile or Animation Hitches artifacts:
    agent-device perf cpu profile start --kind xctrace --template "Time Profiler" --out ./artifacts/app.trace
    agent-device perf cpu profile stop --kind xctrace --out ./artifacts/app.trace
    agent-device perf cpu profile report --kind xctrace --out ./artifacts/app-profile.json
    agent-device perf trace start --kind xctrace --template "Animation Hitches" --out ./artifacts/hitches.trace
    agent-device perf trace stop --kind xctrace --out ./artifacts/hitches.trace
  perf xctrace keeps the .trace artifact on disk; CPU report returns a bounded weighted top-function summary. Do not dump .trace contents into context.
  For Android native CPU/trace evidence, use perf artifacts instead of raw adb/simpleperf/perfetto output:
    agent-device perf cpu profile start --kind simpleperf --out /tmp/cpu.perf.data
    agent-device perf cpu profile stop --kind simpleperf --out /tmp/cpu.perf.data
    agent-device perf cpu profile report --kind simpleperf --out /tmp/cpu-report.json
    agent-device perf trace start --kind perfetto --out /tmp/app.perfetto-trace
    agent-device perf trace stop --kind perfetto --out /tmp/app.perfetto-trace
  Treat native perf output as the agent evidence: for example, state=stopped, outPath=/tmp/app.perfetto-trace, sizeBytes=5392410, method=adb-shell-perfetto. The 5.3 MB raw trace stays in the artifact.
  Keep the saved Simpleperf profile at its stop output path until you generate the report.
  CPU reports return at most ten top functions in structured data and print five in default CLI output.
  Use explicit perf frames, perf memory, perf cpu, or perf trace forms. Aggregate perf was removed in 0.21: bare perf, perf sample, perf metrics, and metrics fail with exact replacements.
  Startup duration belongs to the open command's startup result; read it there.

Memory diagnostics:
  Use perf memory when the symptom is leak/growth/OOM suspicion and you need agent-readable evidence.
    agent-device perf memory sample --json
    agent-device perf memory snapshot --kind android-hprof --out ./artifacts/app.hprof
    agent-device perf memory snapshot --kind memgraph --out ./artifacts/app.memgraph
  Example sample shape:
    {"metrics":{"memory":{"available":true,"totalPssKb":562958,"totalRssKb":570304,"topConsumers":[{"name":"Dalvik Heap","pssKb":213456}]}}}
  Example default snapshot output:
    Memory artifact (android-hprof): /tmp/app.hprof (42MB)
  Prefer perf memory sample over raw dumpsys/leaks output for first-pass agent diagnosis: it keeps arrays bounded and returns only relevant memory evidence.
  Prefer perf memory snapshot over printing heap/memgraph data: snapshots return path, size, kind, method, and support metadata while the large artifact stays on disk for external inspection.
  Unsupported platforms return artifact.available=false with reason/hint; do not pretend a heap or memgraph was captured.

Stabilizers:
  Android animation-sensitive flows:
    agent-device settings animations off
    agent-device snapshot
    agent-device settings animations on
  Re-enable settings you changed before finishing.

Text-entry quirks:
  Local iOS fill reuses focus when the current command identifies the target input and reads its keyboard focus. Readable focused inputs use select-all/delete with read-back before any fallback caret tap. Masked inputs, such as secure fields, that show nothing or a placeholder that is not a mask are not cleared; other masked inputs get deletes with read-back before any fallback caret tap. Masked text the deletes can't reach that shows as many bullets as the placeholder reads as cleared, so the new text is typed next to it. If the same field still shows its placeholder string after fill <target> "", the result is verification: "unconfirmed": an empty web field reports its placeholder as its value, and a field can also refuse the deletes. Check with screenshot instead of trying again.
  iOS Allow Paste cannot be exercised under XCUITest; prefill with clipboard write "some text" instead and test the system prompt manually.
  Android Gboard handwriting/stylus UI can capture text in an IME-owned input instead of the app field. If fill reports that input was captured by the keyboard/IME, use the diagnostic targetInput/actualInput details, inspect keyboard status/get if needed, and switch or disable handwriting outside the command plan before retrying. Do not keep retrying fill/type against the same field while the IME owns focus. If the exact target changes but app-owned formatting prevents raw equality, fill succeeds with verification: "unconfirmed" plus target-bound requested/before/after evidence; inspect that evidence instead of retrying the same mutation.
  iOS accessibility-driven fill types the replacement once and never clears and retypes a read-back mismatch. Exact settled text confirms the entry. Nonempty replacements wait until the confirmation deadline before reporting TEXT_ENTRY_MISMATCH. A value containing only characters in order from the post-clear value plus the request fails with TEXT_ENTRY_MISMATCH, including plain dropped characters and unchanged values; legitimate trimming or masks can also hit this limit ("5" into "$0.00" displaying "$0.05"). Other settled values return verification: "unconfirmed" with requested/before/after/target evidence, including grouping ("00 062 91 77" for "000629177"), currency ("$10.00" for "1000"), and OTP summaries. Missing, reordered, duplicated or stale text can also be unconfirmed, so assert the expected value with a value selector, get/is, or the resulting screen before continuing. For single-line fills ending in a submit key, any non-matching value observed on the same target succeeds unverified, including partial or cleared text; this exception skips dropped-character checks because the submit may change the field. Assert the resulting screen. Multiline fields compare newlines as content. Unreadable or removed fields remain unverified. The coordinate-driven fill route still requires an exact match. After TEXT_ENTRY_MISMATCH, inspect the field and retry fill only if it needs correction, using the --delay-ms value from the error hint. On a readable field that does not show its placeholder string, details.actual reports the value the field holds (redacted for sensitive fills); it is missing when the field cannot be read or shows its placeholder string. When the field reads back empty, the hint names an overlay that may have taken the tap; close it before retrying. When the field still shows its placeholder string, the hint names the placeholder instead.

React Native internals:
  If the question is about React component props, state, hooks, the component tree, performance, render causes, slow components, or rerenders, use help react-devtools instead of inferring from screenshots or logs.
  If a React Native screen shows a wrong value, inspect the screen component with react-devtools inspect: its props and state show the value it received.`,
  },
} as const;

export const qaReportHelpTopics = {
  accessibility: {
    summary: 'Whole-app accessibility review with audit and screen-reader checks',
    body: `agent-device help accessibility

Use this when asked for an accessibility review, a11y audit, or a screen-reader or touch-target check of an app.

Scope:
  Audit findings are advisory heuristics. Audit checks touch-target size, missing accessible names, controls of one role that share one accessible name, and covered controls.
  On Android, audit also prints an estimated TalkBack swipe order. It is an estimate, not observed TalkBack behavior.
  Use voiceover to read spoken labels in an iOS 27 or later Apple runner session. Audit gives findings for review. Do not claim compliance.

Loop for each screen:
  1. Open the app: agent-device open <app>. Run mkdir -p ./a11y-output once.
  2. Run agent-device audit, then agent-device snapshot -i. Audit captures the screen itself, so it goes first.
  3. Record each finding with its kind, role, element name, and size. Audit's pinned refs (@eN-sG) stay valid only until the next snapshot.
     To act on a finding, use the ref from that snapshot -i. The ref numbers can differ, so do not match by ref number.
     Use the element name or identifier that audit prints only when it matches exactly one element in the snapshot. Snapshot -i text prints an identifier only for an element with no label or value, so read identifiers from agent-device snapshot -i --json.
     When the name matches more than one element, or the finding line shows only a role, match by role and by the rect from agent-device audit --json and agent-device snapshot -i --json.
     Act only on a unique element. If no element is unique, report the finding and do not act.
  4. Capture evidence: agent-device screenshot ./a11y-output/<screen>.png --overlay-refs

Coverage:
  Visit every tab, pushed screen, sheet, dialog, and empty, error, and loading state.
  Audit covers the visible screen only. On a long list, run agent-device scroll down 0.8, then run audit again.

Native checks on iOS 17+:
  On an iOS 17+ target served by the XCTest runner, audit also runs Apple's contrast, element detection, hit region, description, and trait checks. Other targets run the heuristic checks only. Apple's Dynamic Type and clipped-text checks are not run, because they resize the app's text; use the large text check below.
  The first audit after an install or update builds the runner once, which takes longer. A system alert over the app stops Apple's checks: audit fails with reason native_audit_blocked_by_alert and names the alert. Run agent-device alert accept or agent-device alert dismiss, then run audit again.
  Native findings have source: "native", auditType, description, and rect in snapshot points when Apple supplies an element. A unique frame match includes the snapshot ref, role, and name. Otherwise, match the rect against a fresh snapshot before acting. A finding without a rect names no element: report it without acting on it. A native hitRegion finding on the frame of a small-target finding is left out, because small-target reports that control with its ref and size.

Additional manual checks:
  Large text: first run agent-device settings text-size to record the current size. Then run agent-device settings text-size accessibility-extra-extra-extra-large, then agent-device open <app> --relaunch. The app adopts the size only after a relaunch.
    Then run audit and screenshot each key screen. Look for clipped, truncated, or overlapping text.
    At the end, set the recorded size again. For example, if the recorded size was large, run agent-device settings text-size large.
  Dark mode: first note the current mode from a screenshot. Then run agent-device settings appearance dark, then screenshot each key screen. Look for low-contrast text and icons by eye.
    At the end, set the noted mode again. For example, if the noted mode was light, run agent-device settings appearance light.
  If settings refuses on this device, such as a physical iPhone, list large text and dark mode as not done.
  Screen reader order and labels: on Android, compare audit's estimated TalkBack order with the visual order. Check suspected order problems with TalkBack on the device.
    On iOS 27 or later, run agent-device voiceover --json. If VoiceOver is off, turn it on in Settings > Accessibility > VoiceOver and return to the app.
    To move forward, run agent-device keyboard press right --modifiers control,option. Use left to move back. Use space to activate only on physical devices.
    After each step, run agent-device voiceover --json. If speech is missing or stale, repeat the read without sending another key. Compare the speech with the expected order, name, role, and state.
    If the device cannot run voiceover, use snapshot to check the order of the elements in the tree. Report VoiceOver order as unchecked.
    Run agent-device close when the test ends. If you changed the VoiceOver setting, restore it on the device. For details, run agent-device help voiceover.
    Audit reports a name that controls of one role share. Check by hand that each label names its target ("Save Lemon Herb Rice", not "Save"), even when it is unique, and that controls of different roles do not share one name. A control must expose its state (selected, checked, disabled).
  Gesture-only actions: every swipe or long-press action needs another way to reach it, such as a visible control or an accessibility action.
    On an iOS simulator or a physical iPhone or iPad, agent-device snapshot -i --actions names the custom actions that a merged element hides.

Fix loop (only when the user asks to fix):
  Change the app source, then reload (Fast Refresh, or agent-device open <app> --relaunch).
  Run audit again on the same screen and confirm the finding is gone. Report the before and after audit output.

Report:
  Group findings by screen. For each finding, give the kind, element name or identifier when shown, ref, screenshot path, and suggested fix.
  List the checks you could not do. Include audit's limitation lines in that list.`,
  },
  dogfood: {
    summary: 'Exploratory QA workflow with reproducible evidence',
    body: `agent-device help dogfood

Use this when asked to dogfood, exploratory test, bug hunt, QA, or find issues in an app.

Goal:
  Find user-visible issues from runtime behavior. Do not read app source or invent findings from code.
  Produce a concise report with severity, repro commands, expected/actual behavior, and evidence paths.

Loop:
  1. Identify target app/platform; ask only if missing.
  2. Create output dirs and open the app. If auth or OTP is required, sign in or ask the user for the code.
  3. Capture baseline snapshot -i and screenshot.
  4. Map top-level navigation, then exercise primary flows and edge states.
  5. For each issue, capture evidence and write the finding immediately, then continue.
  6. Close the session and reconcile the report summary.
  Keep stateful commands serial within the same session. Parallel runs can pollute text fields, focus, alerts, and navigation state.

Platform checks:
  On the first screen, and after a screen changes meaningfully, run audit, then snapshot -i. Audit captures the screen itself, so it goes first. Audit's pinned refs (@eN-sG) stay valid only until the next snapshot. To act on a finding, use the ref from that snapshot -i. Match the finding by the element name or identifier that audit prints, only when it matches exactly one snapshot element, not by ref number. Otherwise use role and rect from the JSON output. Act only on a unique element. Report audit's findings as accessibility findings.
  For a whole-app accessibility review, read help accessibility.
  On iOS, test Back and the edge-back swipe where a screen was pushed. On Android, test system Back and applicable sheet dismissal.
  Where a sheet is dismissible, swipe it down with no edits and expect dismiss. Dismiss it after an edit and expect confirm or save. Then press explicit Cancel.
  When the app autosaves, discards explicitly, requires the flow, or presents the surface as nondismissible, skip that probe.
  Check that each destructive action confirms or offers undo, and that every swipe action is reachable another way.
  To check a field's return key, focus the field, then run keyboard status. Compare returnKey with the field's task. Exercise each control once with press <ref-or-selector> --settle, using reversible test data.
  Follow Apple (https://developer.apple.com/design/human-interface-guidelines/) and Material (https://m3.material.io/foundations/designing/structure) guidance for further platform conventions.

Coverage:
  Navigation, forms, empty/error/loading states, offline or retry behavior, permissions, settings, accessibility labels, orientation/keyboard, and obvious performance stalls.
  React Native warning/error overlays can be real findings or test blockers. Capture them, use react-native dismiss-overlay if unrelated, re-snapshot, and report them.
  Expo Go/dev-client shells: use the provided exp:// or dev-client URL and record whether the shell, project load, or app UI is being tested. On iOS dogfood, prefer agent-device open "Expo Go" <url> when Expo Go is the known shell, then snapshot -i to confirm the project UI rather than the runner splash.
  Android RN/Expo/Re.Pack dev server: direct Android localhost URL opens with a port auto-configure host reachability.
  Categories: visual, functional, UX, content, performance, diagnostics, permissions, accessibility.
  Severity: critical blocks a core flow/data/crashes; high breaks a major feature; medium has friction or workaround; low is polish.

Evidence commands:
  mkdir -p ./dogfood-output/screenshots ./dogfood-output/videos ./dogfood-output/traces
  agent-device open <app> --platform ios
  agent-device snapshot -i
  agent-device screenshot ./dogfood-output/screenshots/initial.png
  agent-device screenshot ./dogfood-output/screenshots/issue-001.png --overlay-refs
  agent-device logs clear --restart
  agent-device logs mark "issue-001 repro"
  agent-device logs path
  agent-device record start ./dogfood-output/videos/issue-001.mp4
  agent-device record start ./dogfood-output/videos/benchmark.mp4 --hide-touches
  agent-device record stop
  agent-device close

Evidence rules:
  Interactive/behavioral issues need step screenshots and usually a repro video.
  Static/on-load issues can use one screenshot; set repro video to N/A.
  Use screenshot --overlay-refs when showing the tappable target or broken state helps repro.

Report shape:
  ./dogfood-output/report.md
  Include date, platform, target app, session, scope, severity counts, and issues.
  For each finding: ID, severity, category, title, affected flow/screen, repro commands, expected, actual, evidence files, notes.
  Target 5-10 well-evidenced issues when available. If no issues are found, report coverage completed and residual risk instead of claiming the app is bug-free.

Rules:
  Findings must come from observed runtime behavior, not source reads.
  After each mutation, use the --settle diff as evidence when available; otherwise re-snapshot.
  Wait timeouts are integer milliseconds in the trailing positional: agent-device wait 'role=tab' 10000. Do not write duration suffixes such as 10s.
  scroll takes a selector-less direction+amount form: agent-device scroll down 0.8. One gesture cannot travel further than 0.8 of the viewport axis, so a larger amount saturates rather than covering more ground; to cross several screens use agent-device scroll down --until <selector> or scroll bottom. Use --settle to wait for the UI to go quiet and get the settled diff.
  Keep commands in the report reproducible; use selectors or refs from fresh snapshots, not guessed coordinates.
  Prefer refs for exploration and selectors for deterministic replay.
  Use logs, network, screenshot --overlay-refs, trace, perf frames, perf memory, native profiles, or react-devtools only when they add evidence to a specific issue.
  Never delete screenshots, videos, traces, or report artifacts during a session.
  Escalate to help debugging or help react-devtools when runtime symptoms require those tools.`,
  },
  validate: {
    summary: 'Engineering self-validation with device evidence and cleanup',
    body: `agent-device help validate

Use this when validating a code change, release candidate, performance fix, visual behavior, logging path, replay, or device-facing regression.

Contract:
  Prove the changed behavior through public agent-device surfaces. Do not validate against stale dist output, a retained stale daemon, or a runner built before the change.
  Keep evidence reproducible: exact commands, target device/app, observed output, artifact paths, and cleanup status.

Required freshness gate before device verification:
  For a TypeScript runtime or CLI output change, start with pnpm build. For non-Android device verification, run pnpm clean:daemon next.
  Before local Android verification, run pnpm build:android before pnpm clean:daemon so the bundled helpers match current source.
  For an Apple runner change, run pnpm build:xcuitest and avoid inherited retained runners from older source. Do not build the Apple runner for TypeScript-only changes.
  Use open --relaunch when startup state matters. Use a purpose-specific --session for multi-step validation.
  CI may cache ~/.agent-device/apple-runner/derived with an exact key that includes the agent-device package and Xcode version. Runner reuse is authorized only by the cache metadata's content manifest, so a restore that fails validation rebuilds; prepare ios-runner already recovers one retryable non-connecting runner launch.

Loop:
  1. Build or prepare the changed surface with the repo command that owns it.
  2. Open the target app/device state explicitly.
  3. Use snapshot -i and press/fill/click/longpress --settle for UI-driving steps.
  4. Use the settled diff as evidence when it shows the changed behavior; otherwise verify with wait/get/is, find text "..." exists, screenshot, logs, network, perf, or trace based on the claim. For text that must appear elsewhere on screen, use wait text: it skips what was typed.
  5. Record timings, token/output size, screenshots/videos, logs, or perf artifacts only when they answer the validation question.
  6. Close sessions and release leases before finishing. Plain close stops a local simulator or emulator this session's open booted unless daemon policy denies device-shutdown; inspect warnings for a local device kept running. When the emulator process its own open launched is gone or cannot be verified, or the session's first open selected a stopped Apple simulator that something else booted before that open's own boot step (boot-owner-unverified), plain close leaves the device running and reports why. A device that was already running when the session first opened it, and that the session has not since booted, keeps running on plain close without a boot-ownership warning; a reopen of the same device keeps an earlier boot-ownership warning until a later open of the session records that it booted the simulator, and a reopen that selects a different device clears it.

Evidence:
  CLI/runtime freshness: pnpm build, pnpm clean:daemon, then agent-device --version or the command under test.
  Apple runner freshness: pnpm build:xcuitest, then a live agent-device command on the target simulator/device.
  Visual claim: screenshot, optionally screenshot --overlay-refs when target mapping matters.
  Runtime/logging claim: logs clear --restart, logs mark, reproduce, logs path.
  Network claim: network dump --include headers when headers are relevant.
  Performance claim: perf frames, perf memory sample, native profile reports, or trace artifacts with bounded output.
  Replay/regression claim: replay or test through the public command path.

Report:
  Summarize what changed, exact validation commands, pass/fail observations, artifact paths, and residual risk.
  If live validation is blocked, state the blocker, device/session, and exact next command needed.`,
  },
} as const;
