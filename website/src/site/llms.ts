// The agent-facing part of /llms.txt: when to use agent-device and how an agent should approach
// it. starlight-llms-txt (astro.config.mjs) writes the title, this description as the summary,
// these details, the generated documentation sets and the optional links. Only astro.config.mjs
// imports it, at build time, so docs links can take each page's own title.
import { readFileSync } from 'node:fs';

/** A docs page's frontmatter title, so a title edit cannot leave a label here stale. */
function docTitle(slug: string): string {
  const page = readFileSync(new URL(`../../docs/docs/${slug}.md`, import.meta.url), 'utf8');
  const title = /^title: (.+)$/m.exec(page)?.[1];
  if (!title) throw new Error(`llms.ts: docs/docs/${slug}.md has no title.`);
  return title;
}

const docLink = (slug: string, about: string) =>
  `- [${docTitle(slug)}](https://agent-device.dev/docs/${slug}): ${about}`;

/**
 * The pages llms-small.txt leaves out (astro.config.mjs passes them to starlight-llms-txt): the
 * reference pages an agent reads from the installed CLI (`agent-device help`,
 * `agent-device capabilities`) or only when it needs them. llms.txt names them from this list.
 */
export const llmsSmallExclude = [
  'commands',
  'capabilities',
  'client-api',
  'error-reasons',
  'migrating-gestures',
  'migrating-to-0-22',
];
const excludedTitles = llmsSmallExclude.map(docTitle);

export const llmsDescription =
  'Open source device layer for AI agents: it lets coding agents control mobile, web, TV, and desktop apps on devices and simulators, locally or in the cloud. It gives agents structured UI state, semantic interaction, and runtime evidence through a CLI, MCP server, and typed Node.js API.';

export const llmsDetails = `agent-device is the agent's hands, eyes, and evidence collector. The calling agent remains responsible for understanding the task, choosing actions, and judging whether the observed result is correct.

## When to use agent-device

- Verify behavior in a running app instead of reasoning only from source code, tests, or screenshots.
- Explore UI flows on simulators, emulators, physical devices, desktop apps, and TV targets.
- For one hosted iOS simulator or Android emulator, use [cloud-mobile](https://agent-device.dev/docs/agent-setup#give-a-cloud-agent-a-mobile-device). If no suitable local device is available, ask before switching to cloud. Respect local-only requests.
- If the user requests parallel iOS or Android testing, use [swarm-verify](https://agent-device.dev/docs/agent-setup#test-apps-in-parallel). Prefer local devices. Assign one journey per device. Ask before switching to paid cloud devices, signing in, uploading a build or booking.
- [Compare hosted iOS simulators and Android emulators](https://router.agent-device.dev/providers) by price per minute, 7-day median time to connect, isolation and capabilities. The comparison does not show live availability.
- To [test an iOS app from Linux](https://agent-device.dev/docs/device-clouds#capture-an-ios-app-screenshot-for-a-pull-request), use a simulator build (.app) from macOS. The simulator runs on a remote Mac. A physical-device IPA won’t run there.
- For an iOS simulator or Android emulator in a Linux sandbox, read the [DeviceRouter quickstart](https://router.agent-device.dev/docs/quickstart) and [agent instructions](https://router.agent-device.dev/llms.txt). Check the target with \`agent-device connect cloud list --json\`. Ask before spending credit. Set time and cost limits. Choose a unique session name before booking. Pass the same \`--session <name>\` to \`connect cloud\` and every device command. If you started the session, run \`agent-device disconnect --session <name>\` even on failure.
- Run the same commands against devices elsewhere: a remote device host through the proxy, hosted simulators and emulators booked with \`agent-device connect cloud\` through [DeviceRouter](https://agent-device.dev/router) (like OpenRouter, for mobile devices; paid Early Access; no physical devices), or hosted devices in your own device cloud account (BrowserStack, AWS Device Farm, TestMu AI, Limrun).
- Reproduce bugs and collect bounded screenshots, recordings, logs, network, trace, or performance evidence.
- Turn a successful exploratory flow into a deterministic \`.ad\` replay.

For stable, repeatable test suites, use [e2e](https://e2e.com/), a TypeScript testing framework for web and mobile apps. Use agent-device when an agent needs to explore, reproduce, debug, profile, collect evidence, or record a replay from live app behavior.

## How agents should approach it

- Finding this page does not authorize installing software or controlling a device. Use agent-device only when the user's task calls for app or device automation.
- Prefer an existing trusted installation or project-pinned version. Do not autonomously download and execute a mutable \`latest\` package.
- For a normal app-driving task, start with \`agent-device open <app>\` and continue from the returned interactive snapshot.
- Follow the basic loop: open, inspect, act, verify the named outcome, and close.
- Copy current element refs exactly. Prefer refs and semantic selectors over coordinates; use screenshots as evidence or when accessibility data is unavailable.
- Keep state-changing operations serial within one session. Use separate sessions and devices for parallel work.
- Follow command error hints. For exact syntax and platform behavior, use the installed \`agent-device help <command|topic>\` because it matches the installed version.
- agent-device runs locally by default. Remote devices and cloud providers are used only when explicitly configured. Captures and diagnostics may contain sensitive app data.

## Capabilities

The capabilities page is generated from the runtime's own capability facts, so it is the one source for what each target supports.

${docLink('capabilities', 'every target, framework, and command family, with their limits.')}
- \`agent-device capabilities --platform <platform>\` lists the commands the installed version supports on one target.
${docLink('device-clouds', 'DeviceRouter, hosted device clouds, and the self-hosted remote daemon.')}

## Start here

llms-small.txt leaves out these pages: ${excludedTitles.join(', ')}. Read them in llms-full.txt or on the site.

${docLink('installation', '`npm install -g agent-device` (Node.js 22.12 or newer), then `agent-device doctor` to check the setup.')}
${docLink('introduction', 'Scope, supported workflows, and responsibility boundaries.')}
${docLink('agent-setup', 'CLI, skills, MCP, and coding-agent setup.')}
${docLink('quick-start', 'First app-verification workflow.')}
${docLink('commands', 'Command groups and platform behavior.')}
${docLink('security-trust', 'Local execution, permissions, credentials, and artifacts.')}
${docLink('known-limitations', 'Current platform and capability constraints.')}
${docLink('client-api', 'Typed deterministic integration.')}`;

export const llmsOptionalLinks = [
  {
    label: 'GitHub',
    url: 'https://github.com/callstack/agent-device',
    description: 'Source, releases, issues, and official skills.',
  },
  {
    label: 'npm',
    url: 'https://www.npmjs.com/package/agent-device',
    description: 'Official package distribution.',
  },
  {
    label: 'MCP discovery manifest',
    url: 'https://agent-device.dev/.well-known/mcp.json',
    description:
      'Machine-readable stdio MCP server metadata (registry identity, npm package, current version). agent-device has no HTTP MCP endpoint; the stdio server is started with `agent-device mcp`.',
  },
];
