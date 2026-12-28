# 0034. Provider plugin registry

Status: accepted. Umbrella #3747; contract and registry #3755.

## Rules at a glance

- The 0.22 plugin contract changes once to version 3.
- One daemon-lifetime registry selects claims from bundled, store, and embedder candidates.
- A package may contribute multiple independently activated kinds.
- Static package claims are validated before import and matched against the factory result.
- Setup owns partial acquisitions; the registry owns successful registrations and cleanup.
- Optional families may be absent; required families retain completeness checks.
- A provider contribution may declare `hostedAttachment` to drive a cloud session; [0042](0042-cloud-sessions-through-installed-plugins.md) owns that route.

## Context

Three things loaded providers: a hand-kept `RESERVED_PLUGIN_PROVIDERS` list, a second list of providers the daemon must have a runtime for, and a store that treated one bad plugin as a daemon startup failure.
Each provider kind also needed its own path for credential fingerprints and for `connect` capabilities, which read manifests the bundled providers do not have.
An embedding host had to fake the store to load a plugin from its own dependencies (#3747).

In 0.22, providers, replay, and platform families need one plugin contract.

## Decision

The options-taking factory remains at the `./agent-device` entry.
The managed store remains the installation owner.
The store calls the factory with `config.json` `plugins[name].options`.
An internal embedding host can pass its own options.
A plugin that takes credentials as options declares no environment variables for them.
Those credentials stay out of the environment fingerprint.
The host resolves the entry with import conditions and falls back to the package root only when the subpath is absent.
For a package without `exports`, the root export is `main`.
An import or setup failure never triggers fallback.
The factory contract has no runtime helper.
The factory contract does not depend on the plugin's module URL.
Plugins import contract types from `agent-device/plugins`.
The host-side `addPluginArtifact(path, { env, cwd })` operation shares the managed store.
The factory returns `{ apiVersion: 3, contributes: [Contribution, ...Contribution[]] }`.
The factory acquires no resources.
The current version 3 contracts are in `packages/plugins/src/contract.ts` and `packages/plugins/src/replay-backend.ts`.
The current registry is in `packages/plugins/src/registry.ts`.

Each contribution has one kind and a narrow host type for that kind.
A `provider` declares its provider id, credentials, optional connection, and setup with a provider host.
This extends the provider claim with optional `build.run(request, context)`.
The CLI selects the provider by id without device setup because the build account is independent of the session.
The optional `build.prepareOnMachine(request)` declares that the builder can work on a machine that core owns.
It checks the staged project before core creates the machine.
Core then gives the returned build step the machine as only its URL and token, and a context with the abort signal, the stage report and the log.
Core alone starts, keeps alive and ends the machine.
A plugin without this member is refused before the machine is created.
A builder declares `build.variables` if it passes the variables that the caller names to install and compile.
Core refuses named variables for a builder without this member, because an ignored variable would fail only after paid compute starts.
A provider that offers no devices declares `build` without credentials, connection, hosted attachment, or setup.
The registry holds the claim of a build-only provider and sets nothing up for it, so version 3 needs no new kind or metadata field.
A separate plugin kind would duplicate claim selection.
The builder must honor the staged source, build id and vendor time limit or refuse before contacting the vendor.
A client-side timer does not satisfy the vendor time limit.
If the provider can prove that no job started, set `AppError.details.dispatched` to `no` on refusal.
A lost reply leaves the job uncertain.
Only `ended()` confirms that compute and billing stopped. Report retained files separately.
Provider setup builds its runtime and returns `{ runtime, platformModule, dispose? }`.
If a required credential is absent, provider setup can return `{ dormant: { reason, message, hint? } }`.
A dormant result holds the provider claim without registering a runtime or disposer.
Providers bundle the engines they use.
The provider host supplies `diagnostics.emit(event)`.
The emitter uses the host request active at the time of the call, including during lease allocation.
The host owns the log and redaction.
The optional `dispose` belongs to that registration.
Device-provider host types are first-party. `src/sdk/plugin-device-host.ts` declares them and states
the reason: publishing them would place the Apple and Android platform declarations in the shared
chunk every `agent-device/plugins` consumer loads.
A `platform` declares a platform family and setup with a platform host.
Platform setup returns inventory and runtime modules, request-provider scoping, and named operations.
Platform setup, doctor, and orphan recovery are explicit operations.
There is no general lifecycle callback.
A `replay-backend` declares a format backend id, such as Maestro.
A `replay-execution` declares the id `ad` for native replay and test.
There is no open-ended `feature` kind.
A new kind requires an explicit decision, a named owner, a typed operation, and a consuming command.

The `agent-device` field in package metadata contains only `apiVersion` and static claims.
Package `name` and `version` establish identity.
The declared engines range establishes the Node floor.
Before import, the host verifies selection identity, entry containment, supported API, Node floor, and unique claims.
After the factory runs with its options, declared and returned claims must be exactly equal without regard to order.
At setup, returned runtime owners and family modules must match their keys.
Credentials, callbacks, and runtime facts remain in code.
This explicitly replaces the former decision that package metadata declares no claims.
Options-dependent credentials cannot be represented reliably in static metadata.

The host validates the whole declaration before publishing any claim.
It reserves claims in deterministic candidate order.
The first candidate keeps its claim when setup reports dormancy or fails.
Later registrations of that claim are recorded as failed.
`cloud` and `proxy` remain reserved.
A manifest and factory mismatch invalidates the package.
A cross-package duplicate fails the losing claim.
The host activates only claims needed by its scope.
Each claim has an independent setup outcome, so a broken provider does not disable a replay claim from the same package.
Setup owns partial acquisitions until it returns.
The registry then owns cleanup.
`registry.close()` is the single idempotent cleanup owner.
It returns an outcome per registration and step.
It never wraps runtimes.
When a later composition step fails, composition closes the registry before it throws.
The registry starts closing activated registrations in reverse order.
Those teardowns run concurrently, so one hanging disposer cannot stall the others.
It shuts each runtime down before its disposer.
Close is memoized.
There is no package-level `dispose`.

A core catalog maps known optional families to install hints.
Engine-free vetted declarations supply help and missing-plugin install commands.
They do not establish whether an engine is installed or working.
Unknown names produce no inferred package.
The authoritative package names use the maintainer-controlled `@agent-device/*` npm scope.
Typed outcomes distinguish absent `plugin-not-installed`, invalid, incompatible API, below-floor Node, duplicate claim, load or setup failure, and stale selection.
Replay setup remains engine-free until the backend is selected.
The runtime registry memoizes engine creation and owns disposal after requests drain.
Client-side source collection and export close their scoped registry.
A missing replay execution returns `plugin-not-installed` before device binding.
A package added after daemon startup returns `daemon-plugin-set-stale`.
The caller finishes sessions and restarts the host.
A changed plugin set takes effect in the next daemon.
The [attachment daemon](0042-cloud-sessions-through-installed-plugins.md) is an exception to this recovery rule because it loads only the assigned provider package.
If that package has no claim for the requested replay backend, the daemon returns `hosted_replay_unavailable` even when a separate replay plugin is installed.
The inventory lists each plugin claim as `active`, `dormant`, or `failed`.
The daemon publishes the inventory in `daemon.json` and shows it in `agent-device daemon status`.
A dormant claim publishes `dormant.reason`; a failed claim publishes `error.reason`.
If lease allocation or the app catalog selects a dormant provider, the daemon returns `INVALID_ARGS` with that claim's reason, message, and hint.
Failure is data.
Behavior keys on `error.reason`, never on the message.
A selected package retains its load, validation, compatibility, or setup reason.
The daemon inventory records failures without stopping other claims.
A client reads daemon inventory from `daemon.json`.
The inventory supplies credential variable names for the client fingerprint.
A client loads store declarations without runtime setup to read connection capabilities.
The daemon record has one reader and distinguishes absent, unreadable, and invalid states.
A missing or stale record reads as stopped; an unreadable or invalid record does not.
An embedded registry does not consult the store for recovery.

The registry receives candidates.
Composition chooses their sources.
One resolver selects required bundled mobile modules, transitional built-in providers, and store or embedder candidates.
Inventory, runtime, request providers, and cleanup read that selection.
Required families retain completeness checks.
Optional families may be absent.
The current composition is in `src/platform-runtime.ts` and the family contract is in `packages/contracts/src/platform-module.ts`.
macOS desktop remains a leaf under the single `apple` identity.
The managed `@agent-device/macos` package holds that leaf with the claim `{ kind: 'platform', family: 'apple', appleOs: 'macos' }` ([#4675](https://github.com/callstack/agent-device/issues/4675)).
A `platform` claim key has an optional `appleOs` part for this claim, and no other family uses it.
The bundled Apple owner keeps the `apple` claim for iOS and tvOS.
At each macOS branch, the owner calls the operations the installed leaf binds.
The leaf owns the two macOS app backends, the desktop surfaces, and the Swift helper.
The owner keeps the one Apple XCTest runner with its macOS wire cases, and gives the leaf a runner capability that is bound to one device.
The owner also gives the leaf the Apple tool routes of the calling request, so the leaf starts no command of its own.
When the package is absent, a macOS request returns `plugin-not-installed` with the install command, and discovery that names no platform omits the Mac.
A leaf of its own family was rejected because device identity would move out of the kernel and split the runner.
A plugin-owned runner was rejected because it needs a second Swift dispatch, build, and signing pipeline.
ADR 0019 defines the platform runtime boundary.

Version 2 plugins receive a typed incompatibility outcome without a compatibility shim.
The external provider plugin [@nomac/agent-device](https://github.com/NoMac-app/agent-device-plugin) version 0.1.0 uses version 2 and needs a coordinated version 3 release.

The accepted order is this ADR, then [#4723](https://github.com/callstack/agent-device/pull/4723) for the Limrun factory on version 2.
One subsequent PR moves the registry and all maintained plugins to version 3: BrowserStack, AWS Device Farm, TestMu, Revyl, Tizen, webOS, Limrun, Maestro, and native replay.
The Limrun Android interactor cutover stays in the Limrun extraction PR under the [#3311 decision](https://github.com/callstack/agent-device/issues/3311#issuecomment-7003449585).
Web [#4597](https://github.com/callstack/agent-device/issues/4597) is the first production `platform` contribution, followed by HarmonyOS #4317, Vega #4672, Linux #4676, and macOS #4675.

## Rationale and alternatives

Static claims permit validation before code import and deterministic ownership.
The factory keeps options-dependent credentials in code.
A manifest-only contract was rejected because it cannot express those credentials.
A shared host was rejected because each kind needs a narrow authority.
A runtime helper was rejected because plugins would depend on a runtime export.
Failing the daemon for one optional plugin was rejected because unrelated claims can still work.

Decision history (2026-11-17): the public artifact manager API in [#4615](https://github.com/callstack/agent-device/pull/4615) narrows the entry's type-only restriction to plugin factories.
Hosts can use the shared manager without adding a runtime helper dependency to plugins.

Decision history (2026-11-19): version 3 replaces the version 2 manifest-free contract to support independently scoped platform and replay contributions.

Decision history (2026-11-22): Version 3 provider setup requires active providers to return their own runtime ([#4974](https://github.com/callstack/agent-device/issues/4974)).
The host-side WebDriver descriptor kept an optional engine in every core install.
Provider plugins now bundle the WebDriver modules they use and emit through the host diagnostics facet.
This duplicates shared code across those plugin packages and keeps it out of core.

Decision history (2026-11-23): Version 3 provider setup also accepts a dormant result during the 0.22 prerelease ([#4852](https://github.com/callstack/agent-device/issues/4852)).
Reporting absent credentials as a setup failure was rejected because an optional provider can be installed before it is configured.
Exceptions from setup still record failed claims.

Decision history (2026-11-23): Device-provider host types stay first-party for 0.22 ([#4981](https://github.com/callstack/agent-device/issues/4981)).
`agent-device/plugins/device-host` is not a published entry. The Limrun plugin reads `DeviceProviderPluginHost`, `ProviderHostCapabilities`, `ProviderAppleHost`, and `ProviderHostKit` through that workspace path, so no third-party device provider can drive an Apple or Android lease through the host.
A published entry of its own was rejected because it would make those platform declarations public API just before release.
A narrowed interface carried by `agent-device/plugins` was rejected because no third-party device provider exists to shape it.
Reopen the decision when one asks, and design the published interface against that consumer.

## Daemon ownership

Clients attach to an existing daemon and cannot start or replace one. Call `ensureDaemon()` to start or replace a detached daemon explicitly. The public SDK supports detached daemon startup. The repository’s internal `src/host.ts` entry can start an embedded runtime for internal callers and tests. The returned client and serializable `clientConfig` identify that exact instance. Attaching checks normal version and code compatibility before checking the instance pin. `close()` in the host process is the only way to shut an embedded runtime down, and returns its `ShutdownReport`. `daemon stop` refuses live embedded ownership with `daemon-owner-embedded` and live unrecognized ownership with `daemon-owner-unrecognized`, without a request or signal. The embedded-ownership refusal names the host PID and directs the caller to close the runtime there. Stop may retire an embedded or unrecognized registration when its recorded host lifetime has provably exited. The CLI cannot replace a live embedded runtime. Registration and its lock remain held while requests or platform owners are unfinished.

The embedder supplies plugin objects directly. They follow the built-ins through the same registry validation; this runtime does not read the plugin store. Plugin failures remain inventory data. The internal host entry returns the client, its attach configuration, and `close()`.

Decision history: owner-only close replaces external embedded shutdown so the CLI cannot end work its host owns; a proven host exit permits registration retirement. The former client-managed startup path was removed in 0.22; explicit ensuring keeps daemon replacement separate from attachment (#3759). The former public `startAgentDevice` API (#3757) was removed in 0.22. The SDK retains explicit detached startup and attachment.

## Alternatives refused

- **Outside shutdown of an embedded runtime.** The host that starts it owns its close. Letting another process close the runtime would cross that ownership boundary and duplicate the host's close handle.

- **Keep the manifest as the contract.** It cannot describe options-dependent credentials, and a
  bundled provider has no package to hold one.
- **A runtime helper such as `definePlugin`.** It would make plugins depend on a runtime export of
  agent-device and its version, which is what a type-only contract avoids.
- **Fail the daemon on a bad plugin.** One broken optional package then takes every provider down.
