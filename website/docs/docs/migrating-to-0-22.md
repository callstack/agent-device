---
title: Upgrade to 0.22
---

0.22 changes how `open` answers, moves several platforms and providers into plugins, and removes old SDK, client, and plugin APIs. Each section below names who it affects and the exact rewrite. A removed option fails with an error. Nothing is silently reinterpreted.

Run your checks on 0.22 before you upgrade production hosts. Stop the running daemon after the upgrade so the next command starts a 0.22 daemon:

```bash
npm install -g agent-device@0.22
agent-device daemon stop
```

## `open` returns the first snapshot

Affects: anyone who runs `open` with an app, URL, or surface, from the CLI, MCP, the Node.js client, or a `.ad` script.

`open <app>`, `open <url>`, `open <app> <url>`, and `open --surface <surface>` now return the interactive snapshot of the opened screen, as `snapshot -i` prints it. This includes a reopen, an app switch, and `--relaunch`. You no longer need a `snapshot -i` right after `open`:

```bash
# 0.21
agent-device open com.example.app --platform ios
agent-device snapshot -i

# 0.22
agent-device open com.example.app --platform ios
```

When you discard the tree, skip the capture:

| Surface | Skip the snapshot |
| --- | --- |
| CLI and `.ad` scripts | `open com.example.app --no-snapshot` |
| MCP | `{ "app": "com.example.app", "snapshot": false }` |
| Node.js | `client.apps.open({ app: 'com.example.app', snapshot: false })` |

In Node.js, the snapshot is on the result:

```ts
const opened = await client.apps.open({ app: 'com.example.app', platform: 'android' });
console.log(opened.snapshot ?? opened.initialSnapshotError);
```

A failed capture keeps the open successful: the result carries `initialSnapshotError` and a warning. An `open` with no app, URL, or surface still sets up only the device and session.

### `--foreground` is removed

The snapshot that `--foreground` returned is now the default. Delete the flag:

```bash
# 0.21
agent-device open com.example.app --foreground

# 0.22
agent-device open com.example.app
```

- The CLI refuses `--foreground` with `INVALID_ARGS` (`Unknown flag.`).
- A `.ad` script whose `open` line still has `--foreground` fails with reason `open_foreground_removed`. Delete the flag from that line. Scripts that 0.22 records never contain it.
- On HarmonyOS, an open whose app never takes the foreground no longer fails. It succeeds with the `open-not-foreground` warning.

### Snapshot first on an iOS simulator

`open --foreground` with no app used to pick the sole running app on the sole booted iOS simulator. In 0.22, run `snapshot` instead. On a local iOS or iPadOS simulator, a `snapshot` with no session attaches to the app already on screen:

```bash
agent-device snapshot -i --platform ios --udid <udid>
```

The output names the app (`Attached: <bundle id>`, `attachedAppBundleId` in `--json`), and the session targets it from then on. It never launches or activates an app. On Home, under a system alert, or on physical, remote, or provider devices, it fails with `SESSION_NOT_FOUND` as before: run `open <app>` then. See [Attach to the app already on screen](/docs/sessions#attach-to-the-app-already-on-screen-ios-simulator).

## Install plugins for platforms and providers

Affects: anyone who uses one of the targets or commands below. iOS, Android, and tvOS stay built in.

These moved out of the `agent-device` package. Install the plugin on the host that runs the daemon:

| You use | Install |
| --- | --- |
| `replay` and `test` with `.ad` scripts | `agent-device plugins add @agent-device/replay` |
| Maestro flows (`--maestro`, `replay export`) | `agent-device plugins add @agent-device/maestro` |
| Web (`--platform web`) | `agent-device plugins add @agent-device/web` |
| macOS desktop targets, `audio probe` | `agent-device plugins add @agent-device/macos` |
| Linux desktop | `agent-device plugins add @agent-device/linux` |
| HarmonyOS | `agent-device plugins add @agent-device/harmonyos` |
| Vega OS | `agent-device plugins add @agent-device/vega` |
| BrowserStack | `agent-device plugins add @agent-device/browserstack` |
| AWS Device Farm | `agent-device plugins add @agent-device/aws-device-farm` |
| Limrun | `agent-device plugins add @agent-device/limrun` |
| ADC | `agent-device plugins add @agent-device/adc` |

Without the plugin, a command that needs it fails with reason `plugin-not-installed`. The error carries `details.package` and `details.installCommand`. After you install a plugin, finish your sessions and run `agent-device daemon stop`, then retry the command. A remote daemon needs its own installation. See [Plugins](/docs/plugins).

### `connect cloud` needs the vendor's plugin

Affects: `connect cloud` users.

A cloud session now runs through the installed plugin package of its vendor, such as `@agent-device/limrun` or `@agent-device/adc`. When that package is missing, inactive, or incompatible, `connect` fails with `cloud_plugin_required` and names the package. Install it and connect again. `cloud_limrun_plugin_required` and `cloud_adc_plugin_required` are replaced by `cloud_plugin_required`.

## Credentials need https or loopback

Affects: anyone who sends a daemon token, cloud credential, or Metro bridge URL over plain `http://` to a host outside loopback, for example a proxy reached by LAN address.

0.22 refuses to send a credential over plain HTTP to a host that is not `localhost`, `127.0.0.0/8`, or `::1`. It fails before connecting, with `INVALID_ARGS` and reason `insecure_credential_transport`. This covers the remote daemon URL, the cloud URL, the Metro bridge URL, and the upstream URL of `@agent-device/proxy`.

Use an `https://` tunnel, or forward a port to loopback:

```bash
# 0.21
agent-device snapshot --daemon-base-url http://192.168.1.20:4310

# 0.22
ssh -L 4310:127.0.0.1:4310 device-host
agent-device snapshot --daemon-base-url http://127.0.0.1:4310
```

If your network already encrypts the route, such as a WireGuard or Tailscale address, set `AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT=1` in the process that sends the credential. Anyone who can read that network path can then read the token. `@agent-device/proxy` ignores this setting. See [Remote access](/docs/security-trust#remote-access).

## Start the daemon before you create a client

Affects: Node.js code that relied on the client starting, replacing, or retiring the daemon, including `client.replay.run()` and `client.replay.test()`.

A client from `createAgentDeviceClient()` now attaches to the daemon for its state directory and never starts or stops one. Remove `daemonLifecycle`, and call `ensureDaemon()` with the same `stateDir` before you create the client:

```ts
// 0.21
const client = createAgentDeviceClient({ stateDir, daemonLifecycle: 'managed' });

// 0.22
import { createAgentDeviceClient, ensureDaemon } from 'agent-device';

await ensureDaemon({ stateDir });
const client = createAgentDeviceClient({ stateDir });
```

Without a daemon, calls on that client fail with `daemon-not-running`. `startAgentDevice()` and its `AgentDeviceHost`, `StartAgentDeviceOptions`, and `DaemonBinding` types are no longer exported. To run commands within one process, start [an in-process host](/docs/client-api#run-in-process) with `startInProcessAgentDevice({ stateDir })`, use `host.createClient()`, and await `host.close()` when done. The CLI and MCP server still start their daemon when needed. See [Daemon lifecycle](/docs/client-api#daemon-lifecycle).

## Removed SDK entry points and exports

Affects: Node.js code that imports from `agent-device`.

0.22 publishes four entry points: `agent-device`, `agent-device/contracts`, `agent-device/selectors`, and `agent-device/plugins`. These subpaths are removed:

| Removed import | Use in 0.22 |
| --- | --- |
| `agent-device/ai-sdk` | The [MCP server](/docs/agent-setup#mcp-server), or tools built on the [Node.js API](/docs/client-api) |
| `agent-device/batch` | `client.batch.run({ steps })` |
| `agent-device/finders` | `client.interactions.find()`, or `parseSelectorChain()` and `listSelectorChainMatches()` from `agent-device/selectors` |
| `agent-device/metro` | `client.metro.prepare()` and `client.metro.reload()` |
| `agent-device/limrun` | Install `@agent-device/limrun` and drive Limrun through the client. See [Limrun](/docs/limrun) |
| `agent-device/remote-config` | Configure the remote daemon URL in your integration. See [Remote proxy](/docs/remote-proxy) |
| `agent-device/install-source`, `agent-device/android-adb`, `agent-device/artifacts`, `agent-device/io` | No replacement. Keep this logic in your integration. |

`isTrustedInstallSourceUrl` is gone with `agent-device/install-source`. Several names in the remaining entry points are also removed, for example `normalizeError` from `agent-device/contracts` (use `normalizeAgentDeviceError` from `agent-device`). For every removed name and its replacement, see [Migrate to 0.22](/docs/build-an-integration#migrate-to-022).

## Update provider plugins to version 3

Affects: authors of provider or replay plugins.

0.22 loads only plugins that declare `apiVersion: 3`. `plugins add` and `plugins update` refuse a version 1 or version 2 package, and one already installed is listed as `failed` with `incompatible-plugin-api`. There is no compatibility mode.

Wrap each contribution in `contributes`:

```diff
 export default () => ({
-  apiVersion: 2,
-  provider: 'example',
-  credentials: { variables: ['EXAMPLE_API_KEY'] },
-  setup: async (host) => ({ runtime, platformModule }),
+  apiVersion: 3,
+  contributes: [{
+    kind: 'provider',
+    provider: 'example',
+    credentials: { variables: ['EXAMPLE_API_KEY'] },
+    setup: async (host) => ({ runtime, platformModule }),
+  }],
 });
```

Declare the same claims in `package.json`, and export the factory from `./agent-device`:

```json
{
  "engines": { "node": ">=22.12" },
  "agent-device": { "apiVersion": 3, "provider": "example" },
  "exports": { "./agent-device": { "import": "./dist/plugin.mjs" } }
}
```

A package without the `agent-device` field, such as one that has only a version 1 `agentDevicePlugin` manifest, is refused. The factory receives the plugin's options from `config.json`. When two plugins claim one provider, the first wins: bundled providers, then installed plugins by package name, then plugins an embedding host supplies. Replay plugins have more changes. See [Migrating from the version 2 contract](/docs/plugins#migrating-from-the-version-2-contract).

## Removed CLI options

| Removed | Use in 0.22 |
| --- | --- |
| `open --foreground` | `open <app>`, which returns the snapshot by default |
| `metro prepare --metro-kind <kind>` | `metro prepare --kind <kind>` |
| `diff snapshot --out <path>` | Remove it. `diff snapshot` prints text and never wrote a file. `--out` still works for `diff screenshot` and `screenshot`. |

Each removed option fails with `INVALID_ARGS`. `connect --metro-kind` and the saved `metroKind` profile field are unchanged.
