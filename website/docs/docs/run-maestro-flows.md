---
title: Run Maestro flows
---

`agent-device` runs a subset of Maestro YAML flows on iOS and Android, and exports `.ad` scripts to Maestro YAML. This is a compatibility layer, not full Maestro support:

- Only the commands and fields in [Supported subset](#supported-subset) run. Anything else fails with source context instead of being skipped.
- Flows run on iOS and Android only.
- `runScript`, `evalScript`, and JavaScript conditions execute flow code on the machine running the agent-device daemon, without a security sandbox. Remote flows refuse these scripts. Run them only in trusted local flows.

For recording and replaying native `.ad` scripts, see [Replay and E2E testing](/docs/replay-e2e).

## Install Maestro support

Install the Maestro plugin to replay Maestro flows or export scripts to Maestro YAML.

```bash
agent-device plugins add @agent-device/maestro
```

Install it on the client machine for source collection and export. When you use a remote daemon, install it on that daemon's host too. An embedded daemon uses the plugins supplied by its host application. Close your sessions and restart the daemon after changing its plugins, then retry your original command with all its arguments. Your flow syntax stays the same.

If the plugin is missing, the error includes `plugin-not-installed` and the installation command. A selected package that fails loading or setup reports its own failure; agent-device does not install a replacement or switch engines. For a store-backed daemon, run `agent-device plugins list --json` on the relevant host. Run `agent-device daemon status --json --state-dir <path>` on the daemon host with its state directory. That command reads a local record; it cannot inspect a remote daemon from your client machine.

## Run a Maestro flow

Pass `--maestro` to `replay` or `test`:

```bash
agent-device replay ./flow.yaml --maestro --platform ios --session e2e-run
agent-device test ./maestro-flows --maestro --platform android --artifacts-dir ./tmp/maestro-artifacts
```

Keep the target binding, such as `--platform ios`, on the `replay` or `test` command. `agent-device help maestro` prints the same subset and boundaries as this page.

## Supported subset

- Flows: `launchApp` (with `clearState`, `permissions`, and Apple-only launch arguments; `permissions` apply after state clearing but before launch, and a `launchApp` without `permissions` touches nothing — there is no silent `all: allow` default); `setPermissions` (mid-flow permission grants, denials, and resets; `all` resolves in the backend — each simctl privacy service on iOS, the declared permissions on Android — with specific entries overriding after it); `runFlow` file/inline; `runFlow.when` and `repeat.while` conditions (`platform`, `visible`, `notVisible`, and `true`, all re-evaluated before every `repeat` iteration); `onFlowStart`/`onFlowComplete`; `repeat` with `times`, `while`, or both; and retry.
- Interactions: `tapOn`, `doubleTapOn`, `longPressOn`, `inputText` on the focused element, `eraseText` (up to 10000 characters), `openLink`, `hideKeyboard`, basic `pressKey`, and `back`; selector targets poll until available and support recursive `index`, `childOf`, `above`, `below`, `leftOf`, `rightOf`, `containsChild`, `containsDescendants`, points, and `optional`; outer command labels are metadata, not target selectors.
- Assertions and navigation: `assertVisible`, `assertNotVisible`, `assertTrue` (literal values and `${VAR}` lookups only; `""`, `"false"`, `"0"`, `"null"`, and `"undefined"` are falsy, everything else is truthy), `extendedWaitUntil`, `scroll`, `scrollUntilVisible`, absolute/percentage/target `swipe`, `takeScreenshot`, `waitForAnimationToEnd`, `clearState`, `stopApp`, and `killApp` (system-initiated process death: `am kill` on ADB-backed Android devices, which refuse a foreground target with `android-kill-requires-background-app` — background the app first, for example `pressKey: Home` — and fail a target whose process survives with `android-kill-process-survived`; iOS, Limrun, and WebDriver-provider backends run it as `stopApp`).
- Scripts: ordered `runScript` file/env scripts with `http.post`, `json`, and `output` variables; `evalScript` inline expressions run flow-scoped JavaScript and write `output.*` leaves for later steps.

## Boundaries

- Selector `id` and `text`: a pattern without regex syntax is a case-insensitive literal. A regex pattern runs on a linear-time engine and is limited to 256 characters. Backreferences, lookahead, and lookbehind fail the step with `maestro_selector_regex_unsafe`.
- Optional checks: `runFlow.when`, `repeat.while`, and `optional` targets share 7 seconds from the last interaction, so use `extendedWaitUntil` to wait longer for a late popup.
- Permissions: every entry is one `settings permission` call, applied in order with `all` first; the step stops at the first entry the selected platform refuses, earlier entries stay applied, and the error names what landed. Android’s only allow level is while-in-use, so `location: inuse` and `location: never` mean `allow` and `deny` there, while `location: always` and `photos: limited` are Apple-only and fail. On iOS simulators, `grant`, `deny`, or `reset` on `notifications` returns `ios-notification-permission-unsupported`. Answer the notification prompt with the CLI command `alert accept` or `alert dismiss`, which this Maestro subset does not include. For `all`, `simctl privacy` determines which services the runtime can change, and current runtimes leave notifications untouched.
- Runtime: iOS and Android only; `launchApp.clearState` and standalone `clearState` support Android and iOS simulators, launch arguments are Apple-only (a map-form argument key gains a leading `-` unless its value is a boolean, as in Maestro), and other standalone device utility/state commands are unsupported.
- Expressions: `evalScript` and condition `true:` fields (`runFlow.when` and `repeat.while` share one evaluator) are evaluated as JavaScript (flow `env` and prior `output` leaves are string-typed); a `true:` field that is a boolean, a `maestro.platform` comparison, or plain literal text after `${VAR}` lookups is decided without JavaScript, with the `assertTrue` falsy table for literal text. A comparison decided this way ignores case, so `'iOS'` matches `ios`. Other fields stay literal or `${VAR}` lookup-only — `assertTrue` supports literals and bare lookups, and other expression-shaped payloads fail loud.
- Selector regular expressions: `id` and `text` patterns run on a linear-time engine. `\s` and `\S` match ASCII whitespace only, as in Maestro, so a no-break space (U+00A0) or narrow no-break space (U+202F) in app text does not match `\s`.
- Environment: flow `env` is the default, `AD_VAR_*` overrides it, and CLI `-e KEY=VALUE` wins over both; override keys follow the flow variable grammar (mixed case and dots allowed), and `AD_*` stays reserved.
- Failure diagnostics: resolved targets and `runFlow` paths are rendered, while `inputText` payloads remain hidden; do not place secrets in diagnostic identifiers.
- Trust: `runScript`, `evalScript`, and JavaScript condition `true:` fields execute flow scripts via `node:vm`, which is not a security sandbox. `runScript` runs in a daemon child process with a 30 s script budget. It may make `http.post` network requests (30 s each, response bodies up to 8 MiB), and its output keys cannot contain a dot. Remote flows refuse `runScript` before reading its file, including files supplied in the replay bundle, and refuse `evalScript` and `true:` fields that need JavaScript. Run these scripts only in trusted local flows. Local `runScript` paths refer to the daemon filesystem: relative paths resolve from the containing flow, and absolute paths and symlinks are allowed.
- Errors and tracking: unsupported commands and fields fail with source context when available; open a focused issue only when implementation work is planned.
- Remote screenshots: `takeScreenshot` uses a daemon-generated path and reports that path in `artifactPaths`. The flow cannot choose a file destination on the daemon host. Animation waits and tap retry comparisons use temporary screenshots that are removed after comparison.
- Session takeover: `--keep-session` is a native `.ad` replay option and is rejected for Maestro YAML.

[ADR 0015](https://github.com/callstack/agent-device/blob/main/docs/adr/0015-direct-maestro-engine.md) lists the deliberate deviations from Maestro. If a missing feature matters for your suite, [open a focused issue](https://github.com/callstack/agent-device/issues/new) with a small flow snippet.

## Resume a failed Maestro flow

A failed Maestro step returns the same replay divergence report as an `.ad` script, including the resume information, and `replay --from <n> --plan-digest <sha256>` resumes it the same way. See [Resume a failed replay](/docs/replay-e2e#resume-a-failed-replay) for the workflow.

For Maestro flows, `--from` counts steps in the top-level plan. A `runFlow` with no condition, or with
a condition that resolves before the run, is flattened into its commands (or dropped when the condition
is false). A control step decided at run time (`runFlow`, `repeat`, or `retry`) counts as one step, and
you cannot resume at a command nested inside it. As with `.ad` replay, restore any state and
environment values the skipped steps would have set before you resume.

## Export `.ad` scripts to Maestro YAML

To run a recorded flow with Maestro, export the `.ad` script to Maestro YAML:

```bash
agent-device replay export ./workflows/checkout.ad --out ./maestro/checkout.yaml
```

`replay export` only converts the file: it does not start the daemon or contact a device. Without `--out`, it prints the YAML to stdout.

Choose a different file for `--out`. If the destination refers to the input script, even through a symbolic link or hard link, the CLI returns `INVALID_ARGS` and leaves the script intact. A separate existing output file is overwritten.

Export escapes regex metacharacters in selector IDs and preserves variable references. `cart.pay` becomes `cart\.pay` so it cannot match `cartXpay`, and `cart.${BUTTON_ID}` becomes `cart\.${BUTTON_ID}`. Maestro still treats the substituted variable value as a regular expression. If the escaped literal exceeds the regex length limit, export reports the source line.

Export warns when a wait has `--scope`, because the Maestro wait does not preserve that capture scope. A native `wait text` matches a literal substring, while the exported Maestro text selector is a full-match regular expression: `Saved` can match `Saved successfully` in the native wait but not in Maestro. For an enabled editable field that is not showing a hint, the native wait matches its identifier or a distinct label, not its typed value or a label that repeats that value, as Android may report. Native text waits can also use a backend text read before scoped snapshot capture, so scope does not necessarily exclude text outside the scoped tree on every backend. Explicit wait timeouts are preserved.

Export preserves trailing blank lines in `inputText` and `env` values. For example, a final `type "Draft\n\n"` step produces an `inputText` value with both line breaks.

If a `type` or nonempty `fill` step sets `--delay-ms` above zero, `replay export` warns that the YAML omits the delay. Use native `.ad` replay to keep it.

Each `open <appId>` exports with an explicit `launchApp.appId`, so a flow can switch between apps and return to the original app. The first app remains the flow's default `appId`; relaunch options and app-specific deep links stay attached to their authored targets.

Deep links, including schemes without `//` such as `tel:` and `mailto:`, export as `openLink`. A standalone `open tel:+15551234567` emits only the link command; `open com.example.app mailto:agent@example.test` emits the app launch followed by the link.

`scroll down 0.25` and `scroll down --pixels 120` each export as one Maestro `scroll`. The exporter warns when it omits a scroll distance or an `--until` condition and its `--max-passes` limit. Use native `.ad` replay if the next step depends on where the scroll stops.

On the native iOS runner, use `tapOn` on a visible dismissal control. If the app supports drag dismissal, use a `swipe` that stays above the keyboard.

On iOS, `tapOn` refuses an element whose tap point is covered by the keyboard. The failure reports `tap_keyboard_occludes_target` with `dispatched: no`. Dismiss the keyboard and retry. If the field dismisses the keyboard on Return, use `pressKey: Enter`.

Export is strict. It writes Maestro YAML for compatible flow actions such as app launch, taps, long press, text input, keyboard dismiss/enter, back, home, text visibility assertions, coordinate swipes, basic scroll, screenshots, and `.ad` `env` directives. `home` exports as `pressKey: Home`, so flows that visit the home screen and reopen the app can be exported. Agent-only inspection or maintenance actions such as `snapshot`, `get`, `record`, `trace`, `settings`, and unsupported selector shapes fail with the source line and command name instead of being silently dropped. Screenshots with compatible `--crop-on` targets export as `cropOn` and require Maestro 2.2.0 or newer. The built-in `replay --maestro` engine does not support `cropOn` yet. Known semantic differences are reported as warnings; for example, `.ad` `fill` exports as `tapOn` plus `inputText`, which may append text in Maestro rather than replacing existing field contents. Native `.ad` `label=` selectors export as Maestro `text:` selectors and warn because Maestro text matching is broader than label-only matching. A strict `wait absent` is reported as unsupported rather than mapped to Maestro's more lenient `notVisible` condition.

## Troubleshooting

- A flow fails on unsupported syntax:
  - Check [ADR 0015](https://github.com/callstack/agent-device/blob/main/docs/adr/0015-direct-maestro-engine.md). If the missing feature matters to your suite, open a focused issue with a small flow snippet.
