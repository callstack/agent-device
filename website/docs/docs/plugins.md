---
title: Plugins
---

Provider plugins add device providers that agent-device does not bundle, such as [BrowserStack](/docs/browserstack), [AWS Device Farm](/docs/aws-device-farm), [Limrun](/docs/limrun), [TestMu AI](/docs/testmu), [LG webOS](/docs/webos), and [Samsung Tizen](/docs/tizen). Installing one requires npm on your host:

```bash
agent-device plugins add @example/agent-device-provider
agent-device plugins list --json
agent-device plugins update @example/agent-device-provider
agent-device plugins remove @example/agent-device-provider
```

`agent-device help connect` and `agent-device help remote` identify known optional providers as
`plugin, install separately` and show their installation commands, even before you install them.
Use the install command shown for your provider. TestMu AI uses `agent-device plugins add @agent-device/testmu`.

If you run `agent-device connect browserstack`, `agent-device connect aws-device-farm`, `agent-device connect limrun`, or `agent-device connect testmu` without its plugin, the error gives that installation
command and tells you to retry your original command. With `--json`, the error has
`details.reason: plugin-not-installed`, `details.package`, and `details.installCommand`.
If the plugin is selected but unavailable, the reason is `plugin-unavailable`; run
`agent-device plugins list --json` to inspect it, then fix its configuration or update the package.

A plugin is needed on the host that runs the device. A device command that sends its request to a
configured remote daemon, such as a saved cloud or proxy connection, is answered by that daemon and
its own plugins, so the host you type on needs no plugin.

Use a full npm package name. For a first-party plugin, a bare name installs the version that matches your CLI. Add `@version` or `@tag` to choose a different release. Updates honor that choice until you add the bare package again.

### Plugins follow CLI upgrades

After you upgrade or downgrade agent-device, the first eligible command moves each first-party plugin you added by its bare name to the version that matches the new CLI. This includes the vendor plugins that `@agent-device/router` installed; a vendor with its own pinned release, such as Run.cloud, moves to the release the new CLI names. The update runs before agent-device starts a local daemon, and a daemon you start yourself runs it on its own host. It installs through npm with your environment and npm settings, as `plugins update` does, and writes to stderr only, so `--json` output stays unchanged:

```text
Updating installed first-party plugins for agent-device 0.22.2.
```

The update never changes a plugin you pinned with `@version` or `@tag`, a local `.tgz`, or a third-party plugin, and it never adds a plugin you have not installed. Vendor plugins of a router you add with `@version` or `@tag` keep that choice. Routers added by agent-device 0.22.1 recorded no choice, so their vendors follow the CLI; pin one with `plugins add <vendor>@<version>`. Help, `--version`, unknown commands, catalog listings, `auth`, `plugins`, `close`, `disconnect` and `daemon` keep the installed plugins. `connect cloud` updates them after sign-in.

The update never stops your command. When it can't finish, your command continues with the installed plugins and stderr shows one of these lines, after the update line when the install had started:

| Line | What to do |
| --- | --- |
| `Plugin update in progress. Continuing with the installed plugins.` | Another agent-device command is changing plugins. No action is needed; a later command updates them. |
| `Plugin update failed (offline). Retrying on first use after five minutes.` | Check your network or npm registry. The reason can also be `release unavailable`, `validation failed` or `install failed`. The previous plugins stay selected. Run `plugins update <package>` to retry now. |
| `Cannot access the plugin home for synchronization. Check its permissions.` | Make `AGENT_DEVICE_HOME` readable and writable by your user. |

A daemon that starts while another agent-device command installs plugins waits for that install to finish, so it starts with the updated set. Interrupting a daemon you started yourself during its update stops npm and leaves the previous plugins selected. A daemon that is already running keeps the plugins it started with. A command that needs a changed plugin returns `daemon-plugin-set-stale`; finish your sessions, restart the daemon on its host, then retry the command.

For a source build, pass an explicit selector such as `@nightly` or install a local `.tgz`. CLIs using the same `AGENT_DEVICE_HOME` share one selection per plugin. Use separate homes and state directories to keep different versions installed side by side.

Each installation lives in an npm project with a lockfile under `AGENT_DEVICE_HOME` (default `~/.agent-device`), and that directory's `config.json` records the selection. Plugin commands leave other settings in `config.json` unchanged. Project config and `--config` cannot select plugins. This home is independent of `--state-dir` and `AGENT_DEVICE_STATE_DIR`.

Install only packages you trust: plugin factories run with the daemon's host permissions and environment. Installs skip lifecycle scripts, so packages must contain ready-to-run JavaScript and assets.

A failed install keeps the previous selection. A running daemon keeps the plugin set and files it started with, including removed installations. To apply changes, close sessions and run `agent-device daemon stop` with the matching `--state-dir`; the next device command uses the new set. Use separate state directories for different plugin homes.

## Install replay and test support

Install the native replay plugin on the daemon host.

```bash
agent-device plugins add @agent-device/replay
```

Finish your sessions and restart that daemon, then retry the original invocation with all its arguments. Native `.ad` scripts keep their syntax, variables, target verification, resume and repair behavior. Ordinary script recording stays in core.

A remote daemon needs its own installation. A local plugin store does not make an engine available remotely.

Maestro YAML replay requires `@agent-device/maestro` on both client and daemon hosts. Maestro suites also need `@agent-device/replay` on the daemon host. `replay export` needs the Maestro plugin on the client only.

A missing installation returns `plugin-not-installed` with the package and installation command. Selected package failures keep `plugin_load_failed`, `invalid_plugin`, `incompatible-plugin-api` or `plugin_setup_failed`; repair or update that selected package. `daemon-plugin-set-stale` requires restarting the daemon after sessions finish. No recovery installs packages or ends sessions automatically.

## See which providers are registered

`agent-device daemon status` shows the state of each plugin claim in the running daemon. This is an active TestMu entry from `daemon status --json`:

```json
{
  "provider": "testmu",
  "source": "store",
  "package": "@agent-device/testmu",
  "version": "0.21.29",
  "state": "active",
  "credentials": { "variables": ["LT_USERNAME", "LT_ACCESS_KEY"], "byBackend": {} }
}
```

`source` is `builtin`, `store`, or `embedder` for a plugin supplied by an embedding host.

- **Active** means the claim is available. An entry with `"buildsOnly": true` offers builds and no devices.
- **Dormant** means the provider is installed and needs a prerequisite such as credentials. The JSON entry includes `dormant.reason`, `dormant.message`, and a hint when supplied. A lease or app catalog request that selects the provider returns that reason and hint. Follow the hint on the daemon host, then restart the daemon.
- **Failed** means the claim encountered an error. The JSON entry includes an `error` with `code`, `message`, and a `reason` such as `invalid_plugin`, `incompatible-plugin-api`, or `duplicate_provider`. Fix or remove the package, then stop the daemon so the next command starts a new one.

When a daemon's `daemon.json` cannot be used, `daemon status` says so instead of reporting a stopped daemon: `unreadable` means the file exists but could not be read, and `invalid` means it was read but is not a daemon record. A missing or stale record means `stopped`; an unreadable or invalid file never does.

When the daemon stops, it closes every plugin once: each runtime shuts down, then its `dispose` runs. A step that fails is logged as `provider_plugin_cleanup_failed` with the provider and step, and the other plugins still close.

`plugins list --json` works without a daemon. It lists your installed plugins with their provider and whether their factory loads and validates; whether `setup` succeeds shows only in a running daemon's inventory. A plugin that offers builds and no devices is marked `builds only`, or `"buildsOnly": true` in JSON. When a daemon is running for the same `--state-dir`, it also reports that daemon's inventory under `daemon`.

When two plugins claim the same provider, the first one wins: bundled providers, then installed plugins in package-name order, then plugins supplied by an embedding host. The others are `failed` with `duplicate_provider`. The first claim holds through both dormant and failed setup outcomes. `cloud` and `proxy` are reserved and can't be claimed.

When the scope has no pending lease end, an allocation that names an absent provider or one that failed to register returns `UNSUPPORTED_OPERATION` with reason `provider-not-registered` before it records a lease. The error lists the registered providers. The `failedPlugins` field lists failed registrations that name the provider or its package, and failures the daemon could not attribute to a package or claim. If a managed provider is absent, the error gives its package and the install command for your daemon's version. Run that command on the daemon host and restart the daemon. Leases with no provider, `proxy`, and `cloud` need no provider runtime.

## Install Maestro support

`agent-device plugins add @agent-device/maestro` installs the optional Maestro engine for `replay --maestro`, `test --maestro`, and `replay export`. [Run Maestro flows](/docs/run-maestro-flows) explains client and daemon installation. `help maestro` remains available without the plugin.

Replay backends appear in plugin inventories with `backend` instead of `provider`. A daemon keeps its plugin set until it stops. Installing a package on a client does not change a remote or embedded daemon's plugin set.

## Create a plugin

The interface is experimental. A plugin package exports a factory at `./agent-device`. Use `agent-device` as a development dependency; plugins import only types from it.

```json
{
  "name": "@example/agent-device-provider",
  "type": "module",
  "engines": { "node": ">=22.12" },
  "agent-device": { "apiVersion": 3, "provider": "example" },
  "exports": {
    "./agent-device": { "import": "./dist/plugin.mjs" }
  }
}
```

```ts
import type { ProviderAgentDevicePlugin } from 'agent-device/plugins';

type ExampleOptions = { credentials?: { username: string; accessKey: string } };

const example = (options: ExampleOptions = {}): ProviderAgentDevicePlugin => ({
  apiVersion: 3,
  contributes: [
    {
      kind: 'provider',
      provider: 'example',
      credentials: {
        // Variables the daemon reads credentials from; none when the caller passes them as options.
        variables: options.credentials ? [] : ['EXAMPLE_USERNAME', 'EXAMPLE_ACCESS_KEY'],
      },
      setup: async (host) => ({ runtime, platformModule }),
    },
  ],
});

export default example;
```

A provider that offers devices uses the `ProviderAgentDevicePlugin` type.

The `agent-device` field in `package.json` declares the contract version and the static claims: `provider` and `replayBackend` name their id, and `replayExecution: true` claims native `ad` execution. Before any import, the host checks the package identity, that the resolved entry stays inside the package, the `apiVersion`, the Node floor from `engines.node`, and that each declared claim is unreserved. The first claim of a kind and id wins, and the claim holds even when that package then fails to load. After the factory runs with its options, the returned claims must equal the declared ones, in any order; a mismatch invalidates the package.

The factory is called with the package's `options` from `config.json` (`plugins["<package>"].options`; leave `installation` unchanged). A JavaScript host that imports the package calls the same factory directly with its own options.

The host resolves the `./agent-device` export with import conditions. It falls back to the package's root export only when that subpath does not exist. If the subpath exists but its import or `setup` throws, the plugin is reported as failed and the root export is not tried.

`setup(host)` receives a `ProviderPluginHost` with `env`, `options`, `clientVersion`, `runHostCommand`, `diagnostics`, and `createError` for host-recognized errors. Build and return `{ runtime, platformModule, dispose? }` using the [provider runtime](https://github.com/callstack/agent-device/blob/main/packages/contracts/src/provider-device-runtime.ts) and [platform module](https://github.com/callstack/agent-device/blob/main/packages/contracts/src/platform-runtime-operations.ts) contracts. The runtime's `provider` and the module owner's `provider` must equal the plugin's `provider`. The module owner must declare `kind: 'provider-runtime'` and a nonempty `instance`.

Check your setup result against `PluginRuntimeSetup` from `agent-device/plugins`. Alongside `provider` and `shutdown`, the runtime must supply `leaseLifecycle`, `ownsDevice`, `getInteractor`, and `deviceInventoryProvider`. Return `undefined` when the device has no active interactor. Otherwise supply the shared app actions, including `tap`, `fill` and `scroll`. If your interactor supports cancellation, read the signal from the optional second argument to `getInteractor(device, context)` as `context?.signal`.

Provider runtimes must return a typed result from `leaseLifecycle.release`. Return `{ release: 'confirmed' }` when the rental is gone, or `{ release: 'unknown' }` when the provider cannot confirm it. Include optional artifact metadata in `provider`. Plugins built against the previous release hook must update their return value before upgrading the daemon.


Call `context.rental?.beforeCreate(key)` before sending a billable create. Send the create only after that call succeeds. Call `context.rental?.rented(instanceId)` as soon as the provider identifies the instance. Use non-secret values for both identifiers.

Implement `leaseLifecycle.recoverRental` to release the recorded instance or find it by the reconciliation key. If lookup supplies the instance ID, call `recordInstance` before deleting it. Return `true` only when the provider confirms release or can rule out a late create. The daemon keeps unresolved rentals fenced across restarts.

Set `runtime.rentalRecoveryPrincipal` to an opaque, non-secret string that identifies the effective provider account and API origin, including settings supplied through plugin options. If you derive it from credentials, persist only the digest. Keep the principal stable when allocation preferences such as device model change. If either the journaled or current principal is missing, or they differ, the daemon keeps the rental fenced.

For new journaled rentals, the principal is required for both `recoverRental` and `recoverExpiredLease`. The daemon uses `recoverExpiredLease` for new rentals from providers that offer only that hook and to adopt historical live and pending lease files.

If your plugin uses Appium or WebDriver, bundle the engine with your plugin and build the runtime in `setup`. Use `host.diagnostics.emit(event)` to record a diagnostic in the active request log.

If required credentials are absent, return `{ dormant: { reason, message, hint? } }` from `setup`. Use a stable reason code and a message describing the prerequisite. Use the hint to explain how to supply it. Omit the runtime, platform module, and disposer for this outcome. Throw when setup fails.

The host checks required runtime methods and owner metadata when it sets the plugin up; operation contracts are checked when used. `dispose` runs once after the runtime shuts down. A failing `setup` cleans up its own resources; the host shuts down a runtime it already received if validation then refuses it.

Keep the factory and `setup` fast, with no network I/O or device allocation; a stalled plugin delays daemon startup. Load platform mechanics through `platformModule.loadRuntime` and perform remote work in request-bound operations.

Incompatible contract changes require a new `apiVersion`; there is no compatibility shim. `plugins add` and `plugins update` refuse a package whose `agent-device` field is missing or names another `apiVersion`, and a package already in the store is listed as `failed` with reason `incompatible-plugin-api`. Plugins can't replace bundled providers or register arbitrary commands.

### Credentials

List the environment variables the provider reads in `credentials.variables`. A local daemon keeps the values it started with; when the shell holds different ones, the first command that allocates a lease refuses with reason `provider-credentials-changed` until the daemon is stopped. The check treats a whitespace-only value as unset. If a lease reads fewer variables on one backend, narrow them with `credentials.byBackend`, for example `{ "android-instance": ["EXAMPLE_API_KEY"] }`. The Limrun plugin declares its account variables and each platform's instance variables this way, so a change to the iOS instance variables does not invalidate an Android lease. Credentials the caller passes as factory options are not in the environment, so list no variable for them.

### Offer builds only

To offer cloud builds without devices, return a provider contribution with `build` and no `setup`. The `package.json` fields stay the same, with `"provider": "example-builds"`:

```ts
import type { AgentDevicePlugin } from 'agent-device/plugins';
import { runBuild } from './build.js';

const exampleBuilds = (): AgentDevicePlugin => ({
  apiVersion: 3,
  contributes: [{ kind: 'provider', provider: 'example-builds', build: { run: runBuild } }],
});

export default exampleBuilds;
```

Your users select it with `agent-device build --builder example-builds`. Leave out `credentials`, `connection` and `hostedAttachment`: they apply to devices, and a build receives its account key in `context.env.AGENT_DEVICE_BUILD_KEY`. `agent-device connect example-builds` returns `provider-builds-only`.

An agent-device release without support for build-only plugins lists the plugin as `failed` with reason `invalid_plugin`. Other plugins keep working.

### Build on a DeviceRouter machine

To build for users who sign in to DeviceRouter, also provide `prepareOnMachine(request)`. Check the staged project there and throw if you can't build it, because no machine exists yet. Return a function that receives `{ apiUrl, token }` and a context with `signal`, `stage` and `log`, builds the app and returns `{ artifactPath }`. The app is a regular file directly inside `request.outDir`, with an extension that matches its contents. Stop work when `signal` aborts. The CLI starts, keeps alive and ends the machine. Never log the token. Without `prepareOnMachine`, the CLI refuses the build before a machine starts.

### Environment variables

Users can name variables for the build with `--env`. To support them, set `variables: true` in `build` and read `context.variables` in both `run` and the function from `prepareOnMachine`. Put the values only in the environment of dependency install and compile. Never put them in a command, a file or a label, and remove them from logs and errors. Without `variables: true`, the CLI refuses `--env` before the build starts.

### Xcode version

To support `--xcode`, set `xcode: true` in `build`, select `request.xcodeVersion` before it sends the source and return the selected `xcodeVersion` with `artifactPath`. A major version such as `27` selects its newest release, and major.minor such as `27.1` is exact. Without `xcode: true`, the CLI refuses `--xcode` before the build starts.

### Build time limit

The vendor must enforce `request.maxMinutes` on the build, even if the CLI loses contact. A timer in your plugin is not enough. If the vendor can't enforce the limit, refuse before you contact it. Throw an `AppError` with `details.dispatched` set to `'no'`, and the CLI reports `No build was started.` followed by your message. Set `dispatched: 'no'` only when no job can exist.

### Build cancellation

When `BuildContext.signal` aborts, stop the remote job and call `ended()` only after the provider confirms that billing has stopped. The CLI waits up to 10 seconds after abort.

### Build stages

A provider with `build.run(request, context)` can report [build stages](/docs/commands#build-timings) through `BuildContext`. Call `context.stage?.('uploading')` immediately before sending the source. Use `queued` while waiting for capacity, `preparing` for setup, `compiling` when compilation starts and `downloading` before fetching the app. Skip stages the builder cannot observe.

A named call ends the previous stage and starts the next. Call `context.stage?.()` without a name to end a stage before cleanup or other unmeasured work. The CLI measures elapsed time locally and adds repeated intervals together. Optional chaining keeps the plugin compatible with older CLIs. Stage reporting does not replace `started({ id })` or `ended()`.

### Connect

To support `agent-device connect example`, add a `connection` to the provider contribution:

```ts
contributes: [
  {
    kind: 'provider',
    provider: 'example',
    credentials: { variables: ['EXAMPLE_API_KEY'] },
    connection: {
      capabilities: {
        leaseKind: 'direct-device-provider',
        requiresAppAttachment: false,
        requiresRemoteDaemon: false,
        supportsArtifacts: false,
        supportsDeferredAppSelection: true,
        supportsDirectPortReverse: false,
        usesCloudWebDriverLease: false,
        holdsCloudDevice: false,
      },
      resolve: async ({ flags, env, cwd, stateDir, host }) => ({ profile }),
      verify: async ({ flags, env, host }) => verification,
    },
  },
],
```

`resolve` validates provider flags and returns `{ profile, extraFlags? }`; `profile.leaseProvider` must match the plugin's `provider`. The host supplies connection identity, session defaults, Metro settings, and persists the profile. `verify` returns the provider verification result. Both also receive `host`, the same `ProviderPluginHost` that `setup` gets, built from the `env` of that call. Both run without allocating a device or setting up a runtime. `agent-device` loads installed plugins' factories, not their `setup`, to read these capabilities. Set the optional `holdsCloudDevice: true` when the provider leases a cloud-hosted device. Each command that uses the lease then requests a five-minute lease window, the same as a proxy or cloud WebDriver lease, not the 60-second daemon default. A daemon whose `AGENT_DEVICE_LEASE_MAX_TTL_MS` is below five minutes refuses that request with `INVALID_ARGS`. Also set `keepsIdleBookedDevice: true` if the provider never stops an idle device that was booked with `connect cloud`. The session then stays open between commands until its credential ends, at the latest at the booking deadline. Leave it out if the provider stops idle devices.

### Package for installation

Bundle the plugin implementation and ship ready-to-run ESM: installation disables lifecycle scripts. Bundle shared helpers with the plugin; `AppError` carries a shared brand so the host preserves its code and details across package copies. Import types with `import type` to keep them out of the runtime dependency graph. A published plugin package names `./agent-device` in its `exports`: that is the subpath the host's loader and the publish checks read, so don't ship a plugin only through the root export or `main`.

## Migrating from the version 2 contract

Version 2 returned `{ apiVersion: 2, provider, credentials, connection?, setup }` from the factory. Version 3 wraps each contribution in `contributes` and declares the static claims in the package's `agent-device` field. There is no compatibility shim: `plugins add` and `plugins update` refuse a version 2 package, and one already in the store is listed as `failed` with reason `incompatible-plugin-api`.

To move a package:

1. Return `apiVersion: 3` with `contributes: [{ kind: 'provider', provider, credentials, connection?, setup }]`; the default export stays a function the host calls with the selection's options.
2. Add `"agent-device": { "apiVersion": 3, "provider": "example" }` and `"engines": { "node": ">=22.12" }` to `package.json`, with the same claims the factory returns.
3. A replay plugin's `setup` now receives only `clientVersion` and `createError`, not the version 2 host with `env`, `options` and `runHostCommand`. A replay backend moves its host-command work into the lazy `replayBackend.create(host)`, whose host offers `runCommand`. A replay execution's `execution.create()` receives no host.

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

```diff
+{"engines": {"node": ">=22.12"}, "agent-device": {"apiVersion": 3, "provider": "example"}}
```

A plugin object with an `apiVersion` other than 3 is listed as `failed` with `incompatible-plugin-api`, and a default export that is not a plugin factory with `invalid_plugin`; the daemon starts without either.

## Create a replay plugin

A replay plugin uses the same managed `./agent-device` factory entry and `apiVersion: 3`. Return a declaration whose `contributes` lists the replay kind: `replay-backend` for a format backend such as `maestro`, or `replay-execution` with `id: 'ad'` for native replay and test. Declare the claim statically in `package.json` as `"agent-device": { "apiVersion": 3, "replayBackend": "maestro" }` or `{ "apiVersion": 3, "replayExecution": true }`. Keep setup engine-free; `create` may asynchronously import the engine when a replay capability is selected.

```ts
{
  apiVersion: 3,
  contributes: [
    {
      kind: 'replay-backend',
      backend: 'maestro',
      setup: (host) => ({ replayBackend: { create(host) }, dispose? }),
    },
  ],
}
```

Replay setup receives the `ReplaySetupHost`: only `clientVersion` and `createError`. For a format backend, setup returns `{ replayBackend: { create(host) }, dispose? }`. The backend implements source collection, source inspection, replay execution, and export. Its `ReplayBackendHost` supplies dispatch-related services and request cancellation; each replay command supplies its host environment, session access, and `invoke`.

For the native `replay-execution` contribution (`id: 'ad'`), setup returns `{ execution: { create() }, dispose? }`. The object returned by `create()` implements `inspectAdReplay`, `runAdReplay`, and `runReplayTestSuite`. The id `ad` is reserved: a `replay-backend` contribution cannot claim it. Return only the factory for your kind: the host rejects a native setup that provides `replayBackend`, or a format setup that provides `execution`.

The daemon owns sessions, policy, selector/ref authority, and device cleanup. `dispose` runs once after requests drain. Client-side source collection and export dispose their scoped plugin registry when the operation ends.


## Install a local plugin artifact

On each host that needs the plugin, install its `.tgz` file. Use `./` or `../` for a relative path, or provide an absolute path:

```sh
agent-device plugins add ./provider-plugin.tgz --json
agent-device plugins list --json
```

The archive must contain an npm package with a name, an exact version, and an `./agent-device` export. Installation does not run package lifecycle scripts or load the plugin factory. The list command loads the factory to check compatibility. The installation returns an `artifact` receipt with compatibility marked `unchecked`. Run `plugins list --json` for the checked `plugins` inventory, including the artifact's installation ID and SHA-512 integrity. If the package is already selected, remove it before adding the artifact. `plugins update` does not update artifacts from the registry; remove the selection and add the replacement artifact. Finish active sessions and restart the daemon after changing the selection.
