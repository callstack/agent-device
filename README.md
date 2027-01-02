<a href="https://www.callstack.com/open-source?utm_campaign=generic&utm_source=github&utm_medium=referral&utm_content=agent-device" align="center">
  <picture>
    <img alt="agent-device: open source device layer for agents" src="website/docs/public/agent-device-banner.jpg">
  </picture>
</a>

---

# agent-device

[![npm version](https://img.shields.io/npm/v/agent-device.svg)](https://www.npmjs.com/package/agent-device)
[![CI](https://github.com/callstack/agent-device/actions/workflows/ci.yml/badge.svg)](https://github.com/callstack/agent-device/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-black.svg)](LICENSE)
[![Glama MCP server](https://glama.ai/mcp/servers/callstack/agent-device/badges/score.svg)](https://glama.ai/mcp/servers/callstack/agent-device)

**Open source device layer for AI coding agents.** Let coding agents control mobile, web, TV, and desktop apps on devices and simulators, locally or in the cloud, through a CLI, built-in MCP server, or typed Node.js API.

<!-- Intro rule: category line, job pitch with the platform list, works-with/proof lines, nothing else. Per-platform transports, tool names, vendor lists, and support caveats belong in "How it works" and website/docs, never here. Every name in the proof lines must link to public evidence. -->

Let your coding agent verify its changes in the running app. `agent-device` lets agents inspect, control, debug, and verify apps on iOS, Android, and HarmonyOS (simulators, emulators, and physical devices), plus tvOS, Android TV, Fire TV (Fire OS), Amazon Vega OS TV (Vega Virtual Device), web, macOS, and Linux. Agents read token-efficient accessibility snapshots instead of reasoning over screenshots alone, act through refs and selectors, and save evidence for review. It also coordinates device access across parallel agent worktrees and connects to remote device clouds.

Works with Claude Code, Codex, Cursor, Windsurf, Cline, Goose, and any agent that can run a CLI or connect over MCP, or as the runtime under agents you build with the [Node.js API](https://agent-device.dev/docs/client-api) or [Eve](https://agent-device.dev/docs/eve). Developers at [Expensify](https://www.callstack.com/blog/how-expensify-uses-agent-device-for-mobile-bug-evidence-and-profiling), [Shopify](https://x.com/mustafa01ali/status/2036577353178943826), and [others](#who-uses-agent-device) use it to verify their apps.

<p>
  agent-device powers mobile automation in
  <a href="https://e2e.com/?utm_source=github&utm_medium=organic&utm_campaign=agent-device-readme-202610&utm_content=readme-powered-by">
    <img src="docs/assets/e2e-favicon.svg" width="24" height="24" align="middle" alt="">
    e2e</a>
  and
  <a href="https://github.com/pingdotgg/t3code">
    <img src="docs/assets/t3-code-logo.svg" width="24" height="24" align="middle" alt="">
    T3 Code</a>.
</p>

## Quick start

Install the CLI and check setup. It requires Node.js 22.12 or newer; web automation requires Node.js 24 or newer. See [Installation](https://agent-device.dev/docs/installation) for target requirements.

```bash
npm install -g agent-device@latest
agent-device doctor
agent-device help workflow
```

Run `doctor` yourself before you hand the CLI to an agent. `help workflow` links to the guides for debugging, replay, and profiling.

### Cursor plugin manifest

The [Cursor-format manifest](.cursor-plugin/plugin.json) loads the [skills directory](skills/). Install the agent-device CLI separately where the agent runs. Loading the plugin in Cursor and Grok Build is unverified.

With your app installed on a local simulator, try this prompt:

> Use agent-device to open my app on the local iOS simulator. Check the sign-in screen and save a screenshot. If no simulator is available, stop.

Local use needs no DeviceRouter account. For paid hosted sessions, see [Cloud devices with DeviceRouter](#cloud-devices-with-devicerouter).

### Test an app without a local device

Install the [cloud-mobile skill](skills/cloud-mobile/SKILL.md) to use one hosted iOS simulator or Android emulator. Try this prompt to check your setup without spending credit.

```bash
npx skills add callstack/agent-device --skill cloud-mobile
```

> Use /cloud-mobile to plan a test of my iOS app from Linux. Check whether my build works on a simulator. Stop before signing in, uploading a build or booking a device.

### Test iOS and Android apps in parallel

For a coding agent that can delegate tasks, install the [swarm-verify skill](skills/swarm-verify/SKILL.md) after the CLI.

```bash
npx skills add callstack/agent-device --skill swarm-verify
```

Give the agent a simulator `.app` and bundle ID or an Android APK and package name. Try this prompt with a demo build.

> Use /swarm-verify on two local devices. Have one agent check search and the other check cart updates. Use test data. Stop before checkout. Report any bugs with screenshots.

See [parallel testing setup](https://agent-device.dev/docs/agent-setup#test-apps-in-parallel) for local tools and cloud limits.

### Drive an app from the CLI

Add a contact in the built-in iOS Contacts app:

```bash
# Start a session.
agent-device open Contacts --platform ios
# Prints the first interactive snapshot; refs vary.
# @e2 [button] "Add"

# Use the ref and wait for the UI to settle.
agent-device press @e2 --settle
# The diff includes:
# + @e7 [text-field] "First name"

agent-device fill @e7 "Ada" --settle
# The next diff shows changed values and current refs:
# - @e7 [text-field] "First name"
# + @e14 [text-field] "Ada"
# = @e15 [text-field] "Last name"

# Capture evidence and close the session.
agent-device screenshot ./contact-form.png
agent-device close
```

Refs are valid only in the latest output: after a `--settle` command, use the refs in its diff, and take a new snapshot only if the diff omits what you need. Snapshots come from the app's accessibility tree, so clear labels, roles, and test IDs make agent runs more reliable; use screenshots and video as evidence or when accessibility data is poor.

![agent-device demo showing Codex using agent-device to create a new contact in the iOS Contacts app from a simple prompt](./website/docs/public/agent-device-contacts.gif)

### Add MCP tools to your agent

`agent-device mcp` starts the official stdio MCP server, exposing the installed commands as structured tools over the same execution path as the CLI:

```json
{
  "mcpServers": {
    "agent-device": {
      "command": "agent-device",
      "args": ["mcp"]
    }
  }
}
```

See [AI agent setup](https://agent-device.dev/docs/agent-setup) for per-client setup and when to prefer plain CLI over MCP.

### Script it from Node.js

`createAgentDeviceClient()` gives Node.js code typed access to the same commands, as model tools in your own agent or from orchestration code:

```ts
import { createAgentDeviceClient, ensureDaemon, isAgentDeviceError } from 'agent-device';

await ensureDaemon();
const client = createAgentDeviceClient({ session: 'qa-run' });
try {
  await client.apps.open({ app: 'com.apple.Preferences', platform: 'ios' });
  const snapshot = await client.capture.snapshot({ interactiveOnly: true });
  const button = snapshot.nodes.find((node) => node.role === 'button');
  if (button) await client.interactions.press({ ref: button.ref });
} finally {
  await client.sessions.close().catch((error) => {
    if (isAgentDeviceError(error) && error.code === 'SESSION_NOT_FOUND') return;
    console.error('Session cleanup failed:', error);
    process.exitCode = 1;
  });
}
```

See the [Node.js API](https://agent-device.dev/docs/client-api), the [runnable examples](https://github.com/callstack/agent-device/tree/main/examples/sdk), and the [Eve integration guide](https://agent-device.dev/docs/eve).

## What agents can do

- **Inspect app state** through accessibility snapshots, refs, and selectors, and profile React Native renders to find what makes an interaction slow.
- **Act on visible UI** by tapping or pressing elements, filling fields, scrolling, making gestures, waiting, asserting state, and handling alerts.
- **Diagnose failures** with screenshots, video, logs, traces, network data, performance samples, crash details, and React profiles.
- **Repeat workflows** by saving working steps as `.ad` scripts for local use or CI. Export strict Maestro YAML when needed.

See [Commands](https://agent-device.dev/docs/commands) for the commands and evidence each target supports.

![Diagram of the agentic development loop: humans assign tasks, agents write and review code, agent-device verifies mobile apps, pull requests receive evidence, and bugs or performance issues lead to fixes](./website/docs/public/agentic-development-loop.svg)

## What to ask your agent

With the CLI installed, prompts like these work end to end:

- "Implement the onboarding screen, run it on the iOS simulator and Android emulator, and attach screenshots."
- "Reproduce this crash and capture the logs that lead up to it."
- "Check whether this change causes unnecessary React Native re-renders."
- "Explore the checkout flow once, save it as a replay script, and run it in CI."
- "Verify this pull request on a physical device and attach reviewable evidence."

## Next steps

- [AI agent setup](https://agent-device.dev/docs/agent-setup): skills, project rules, and per-client setup for Cursor, Codex, Claude Code, Windsurf, and others.
- [Quick start](https://agent-device.dev/docs/quick-start): open an app, read its UI, and interact with it from the command line.
- [Replay and E2E testing](https://agent-device.dev/docs/replay-e2e) and [Debugging and profiling](https://agent-device.dev/docs/debugging-profiling): repeatable tests and bug hunting.

## Where to run agent-device

The same session and evidence model works at every step: the agent explores the app, captures evidence, saves a replay, runs it in CI, and moves onto remote devices.

| Path | Best for | Start with |
| --- | --- | --- |
| Local | Trying commands and debugging apps on simulators, emulators, physical devices, macOS, and Linux. | Follow the Quick Start. |
| CI/CD | Automated pull request and merge validation with replay scripts and captured artifacts. | Try the [EAS workflow template](https://github.com/callstackincubator/eas-agent-device/blob/main/.eas/workflows/agent-qa-mobile.yml). |
| Cloud / remote | Linux runners, managed devices, and remote jobs. | Book a hosted iOS or Android device with [DeviceRouter](#cloud-devices-with-devicerouter), set up a [remote proxy](https://agent-device.dev/docs/remote-proxy), connect a [device cloud](https://agent-device.dev/docs/device-clouds) (BrowserStack, AWS Device Farm, TestMu AI, and Limrun through `agent-device plugins add`), or [contact Callstack](mailto:hello@callstack.com) for team QA. |

## Cloud devices with DeviceRouter

**One endpoint. Every simulator.** [DeviceRouter by Callstack](https://agent-device.dev/router) gives AI agents a wide variety of hosted iOS and Android devices from the same CLI.

- **Choose your provider:** Add `--vendor <id>` to `connect cloud` to use only that provider. Otherwise, DeviceRouter tries matching providers from lowest to highest price per minute. Narrow the matches with `--device`, `--os` and `--needs`.
- **One API key, one prepaid balance:** each session costs the provider's list price per minute, with no markup. [See pricing](https://agent-device.dev/router).
- **Spending caps built in:** `--max-minutes` limits how long a session runs, and `--max-usd` caps what it can charge.
- **Virtual devices only:** every device is a simulator or an emulator. Capabilities differ by provider; see [Device clouds](https://agent-device.dev/docs/device-clouds#devicerouter).

```bash
npm install -g agent-device@latest
agent-device auth login
agent-device connect cloud --platform ios --max-minutes 10 --max-usd 0.50 --session quickstart
agent-device disconnect --session quickstart
```

Out of the box, `connect cloud` routes to providers agent-device supports natively. `connect cloud` installs and keeps `@agent-device/router`, which adds the ADC, Limrun, Revyl and run.cloud plugins. If that install fails, run the command it prints. Always run `disconnect`: a session that isn't disconnected bills until its time limit, and it settles on a confirmed `disconnect`. See [Device clouds](https://agent-device.dev/docs/device-clouds#devicerouter) for the full workflow. DeviceRouter is in paid Early Access for business use. [Join the waitlist](https://agent-device.dev/router).

## How it works

`agent-device` keeps device state in sessions. It uses a local accessibility bridge for iOS Simulator snapshots and XCTest for iOS interactions, physical iOS, and tvOS; ADB and the snapshot helper on Android, Android TV, and Fire OS; HDC and ArkUI `uitest` on HarmonyOS; Vega CLI/VDA on the Vega Virtual Device; a local helper on macOS, including Electron and other Chromium-based apps through the accessibility tree; and AT-SPI on Linux.

Support depth varies by target. Some backends, such as HarmonyOS and Vega OS, cover a subset of commands; run `agent-device capabilities --platform <platform>` to see what a target supports. The [capabilities matrix](https://agent-device.dev/docs/capabilities) shows which commands each target, desktop, web, and cloud provider supports.

Sessions are scoped to the caller's git worktree, and host-local device claims stop parallel agents from taking over each other's simulators and emulators. Run `agent-device device status` to inspect ownership without a daemon, and `agent-device device release --stale` to release claims whose owner is reclaimable: its process exited, or a newer daemon replaced it, even if the replaced daemon still runs. The same commands drive hosted devices on [BrowserStack, AWS Device Farm, TestMu AI, and Limrun](https://agent-device.dev/docs/device-clouds).

`agent-device` uses the inspect-act-verify process from Vercel's [agent-browser](https://github.com/vercel-labs/agent-browser) for mobile, TV, and desktop apps. Basic `--platform web` support runs `agent-browser` in the same session and replay system.

## FAQ

### What is agent-device?

`agent-device` is a command-line tool and MCP server that lets AI coding agents inspect, control, and verify mobile apps and save evidence for review. It supports iOS, Android, HarmonyOS, TV, web, macOS, and Linux.

### Is there an MCP server for mobile app automation?

Yes. `agent-device mcp` starts the official stdio MCP server. The Quick start above has the client config, and [AI agent setup](https://agent-device.dev/docs/agent-setup) covers per-client details.

### Does it work with React Native, Expo, Flutter, and native apps?

Yes. `agent-device` supports native iOS and Android apps, plus React Native, Expo, and Flutter apps on supported targets. The commands and evidence vary by target.

### How is it different from mobile MCP servers?

The MCP server is one entry point to the same runtime used by the CLI and typed Node.js API. Sessions, device ownership, selectors, evidence, replay, CI workflows, and cloud routing stay consistent across all three.

### Can I build my own agent or QA product on agent-device?

Yes. The typed Node.js client is a public surface over that same runtime, so an agent you build inherits everything above. Start from the [Node.js API](https://agent-device.dev/docs/client-api) or [Eve](https://agent-device.dev/docs/eve) guide.

### How is it different from Appium, Detox, or Maestro?

With `agent-device`, an agent reads app state and chooses each command at run time. For stable, repeatable test suites, use [e2e](https://e2e.com/), a TypeScript testing framework for web and mobile apps. `agent-device` can also save its runs as `.ad` scripts or export them as strict Maestro YAML.

### Can agent-device run in CI?

Yes. Record a run as an `.ad` script, replay it in CI, and keep the screenshots and logs as artifacts; the [EAS workflow template](https://github.com/callstackincubator/eas-agent-device/blob/main/.eas/workflows/agent-qa-mobile.yml) is a working example.

## Articles and videos

### Articles

- [Build an AI QA agent for Expo apps with EAS Workflows](https://expo.dev/blog/build-an-ai-qa-agent-for-expo-apps-with-eas-workflows-in-minutes-today)
- [Agent Device: iOS & Android automation for AI agents](https://www.callstack.com/blog/agent-device-ai-native-mobile-automation-for-ios-android)
- [Building mobile QA agents with Vercel Eve](https://www.callstack.com/blog/building-reviewable-mobile-qa-agents-with-vercel-eve)
- [How we optimized Agent Device for mobile app automation](https://www.callstack.com/blog/how-we-optimized-agent-device-for-mobile-app-automation)

### Videos

- [Verifying mobile apps with agent-device](https://youtu.be/kZDU-k5r9kE)
- [Using agent-device in an AI coding workflow](https://youtu.be/dfVG_aNPkW4)
- [Cloud agents that test mobile apps on real devices](https://youtu.be/r5P0detC4bs?is=_KB6SZbLFRB1au_z)

## Who uses agent-device?

Teams and developers at Callstack, JPMorgan Chase, [Expensify](https://www.callstack.com/blog/how-expensify-uses-agent-device-for-mobile-bug-evidence-and-profiling), [Shopify](https://x.com/mustafa01ali/status/2036577353178943826), Kindred, [Total Wine & More](https://www.callstack.com/podcasts/how-ai-is-changing-react-native-development-and-testing), [LegendList](https://x.com/jmeistrich/status/2036398735698305178), HerLyfe, App & Flow, and others use `agent-device`.

## Documentation

- [Docs](https://agent-device.dev/)
- [Agent-readable docs](https://agent-device.dev/llms-full.txt)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

<p align="center">
  <a href="https://blacksmith.sh/">
    <img src="docs/assets/blacksmith-ci.png" width="280" height="96" alt="CI powered by Blacksmith">
  </a>
</p>

## Made at Callstack

`agent-device` is open source under the MIT license. Visit [agent-device.dev](https://agent-device.dev/) or [contact Callstack](mailto:hello@callstack.com).
