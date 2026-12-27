# ADR index — read this when…

| ADR | Read when you touch… |
| --- | --- |
| [0001 Provider-First Integration Scenarios](0001-provider-first-integration-scenarios.md) | integration testing strategy, provider transcripts, the scenario harness |
| [0002 Persistent Platform Helper Sessions](0002-persistent-platform-helper-sessions.md) | helper process lifecycle, keep-alive semantics |
| [0003 Daemon Command Registry (redirect)](0003-daemon-command-registry.md) | redirects to 0008 for the daemon facet, predicates, and request-policy traits |
| [0004 iOS Snapshot Backend Strategy](0004-ios-snapshot-backend-strategy.md) | the two public iOS snapshot modes, bridge acquisition and its XCTest fallback, presentation, the coordinate space a capture publishes, in-place system surfaces |
| [0005 iOS Runner Interaction Lifecycle](0005-ios-runner-interaction-lifecycle.md) | XCTest runner sessions, leases, adoption, idle-stop |
| [0006 Daemon RPC Protocol Version](0006-daemon-rpc-protocol-version.md) | remote daemon HTTP/JSON-RPC compatibility |
| [0007 Remote Device Leases](0007-remote-device-leases.md) | leases, tenancy, provider-owned devices |
| [0008 Command Descriptor Registry](0008-command-descriptor-registry.md) | command additions or changes, any surface projection (CLI/MCP/client/batch), timeout policy, daemon route and request-policy traits |
| [0009 Apple Platform Consolidation](0009-apple-platform-consolidation.md) | Apple platform family, apple/appleOs axes, the apple-leak guard |
| [0010 Error system conventions](0010-error-system.md) | error codes, hints, normalizeError, typed error signals |
| [0011 Interaction Guarantee Contract](0011-interaction-guarantee-contract.md) | interaction dispatch paths, fast paths, guards, the guarantee matrix, parity tables |
| [0012 Interactive Replay](0012-interactive-replay.md) | replay healing/`--update`, diagnostic resolution disclosure, bounded `.ad` target-binding evidence, bounded divergence wire/error handling, plan-bound replay-only `--from` semantics, and agent-supervised re-record repair ("heal-by-doing") |
| [0013 Unified Gesture Plans](0013-unified-gesture-plans.md) | gesture API/routing, contact topology, multi-touch geometry, native pointer injection, two-finger pan |
| [0014 Session Ref-Frame Lifetime](0014-session-ref-frame-lifetime.md) | ref authorization epochs, complete/partial issuance, pre-side-effect expiration, replay/batch compatibility, and cross-platform stale-mutation policy |
| [0015 Direct Maestro Compatibility Engine](0015-direct-maestro-engine.md) | Maestro YAML parsing/execution, compatibility observation policy, conformance, performance gates, gesture integration |
| [0016 Active-Session Script Publication](0016-active-session-script-publication.md) | publication of an armed open-to-destination `.ad` script that retains its live session |
| [0017 Parameterized Recorded Inputs](0017-parameterized-recorded-inputs.md) | safe authoring of sensitive fill inputs as `${VAR}` placeholders across recording, replay, and repair |
| [0018 Unified Request Event Journal (Partly accepted)](0018-unified-event-journal.md) | event/diagnostic vocabulary, journal scopes and sinks, progress-channel separation, observability-only state |
| [0019 Request-Bound Platform Runtime](0019-request-bound-platform-runtime.md) | platform-package boundaries/composition, device discovery, runtime facts/facets, request binding, provider ownership, platform-shaped session resources, durable reattachment, daemon-handler migration |
| [0020 Composable Recorded Fragments (Proposed)](0020-composable-recorded-fragments.md) | lifecycle-free recorded fragment capture/composition, entry guards, fragment-local addresses/digests, staleness, and native `.ad`/Maestro composition |
| [0021 Simlock-Leased Devices Through Ordinary Local Runtimes](0021-simlock-leased-devices.md) | operation of a Simlock-leased simulator or emulator, and the reason for no agent-device allocator integration |
| [0022 Daemon platform runtime coupling and ownership](0022-daemon-platform-runtime-coupling.md) | daemon imports of root `platform-runtime-*` modules, the coupling ban that replaces R76 edge classification, the R75 session-authority ratchet, the route-depth rule |
| [0023 Entry-to-Platform Hop Audit](0023-end-state-hop-trace.md) | the hop counting definition, roles, and deletion test behind the route-depth rule; measured counts are in `docs/evidence/` |
| [0024 Screen Recording — One Coordinator, Two Facts](0024-screen-recording-provable-signal.md) | `record start`/`stop` lifecycle, separate export-exists / recorder-stopped facts, backend stop-and-collect contract, coordinator recovery, the amendment to ADR 0019 §5 and the capture-kit recovery contracts, and the failed-finish cleanup fix |
| [0025 Foldable Apple Panels — Capture the Lit Panel](0025-foldable-apple-panels.md) | iPhone Duo outer/inner panels, the screen authority (CoreDevice display info in the default set, the guest panel read in a scoped set), black-panel capture from `simctl`'s implicit display default, derived (never asserted) pose, `fold` pose control with guest hinge and scoped-set panel readback, and the Android emulator posture amendment |
| [0026 Scroll Clip Authority](0026-scroll-clip-authority.md) | iOS scroll indicators and the visible band, parent-edge ownership instead of ancestor traversal, permitted node removal from interactive snapshots, and ejection dispositions |
| [0027 Descriptor Root Size vs Eager-Closure Budget](0027-descriptor-root-vs-eager-closure-budget.md) | accepted: the eager-closure budget permits only a statement-neutral hub split (containment + added-module novelty + flat top-level-statement weight); `packages/command-registry/src/registry.ts` may be split |
| [0028 Capability-Family Cell Vocabulary — Retain Compile-Checked Declarations](0028-capability-family-cell-vocabulary.md) | rejected single-source cell table; retained explicit input contract, exhaustive owner facts, optional-cell fallback, and lifecycle authority |
| [0029 Daemon Policy](0029-daemon-policy.md) | `AGENT_DEVICE_DAEMON_POLICY`, limits on daemon commands, devices, or device shutdown, and where operator rules are enforced for batch/replay steps |
| [0030 Process Lock Exclusion](0030-process-lock-exclusion.md) | process-lock publication/reclaim/release, retained mutation guards, and the single-protocol upgrade boundary |
| [0031 macOS Native App Backend](0031-macos-native-app-backend.md) | `AGENT_DEVICE_MACOS_APP_BACKEND`, macOS app sessions without XCTest Automation Mode, the accessibility-only pointer action rule, and the ghost cursor |
| [0032 Layering Graph Engine](0032-layering-graph-engine.md) | replacement evaluation for `scripts/layering/` graph rules with dependency-cruiser or fallow `boundaries`, the reason that graph-based layering checks share one replaceable import model, the measured edge-set and parity gaps, and the revisit triggers |
| [0033 Collocation decision table](0033-collocation-decision-table.md) | moves or additions for files in umbrella #3276 §5, renewed proposals for a move that the table refused, a zone's collocation decisions, logic in contracts, and `@agent-device/gestures` |
| [0034 Provider plugin registry](0034-provider-plugin-registry.md) | provider plugins, the `agent-device/plugins` contract, the first-party device-provider host types, plugin sources and order, duplicate provider ids, plugin failure isolation, the daemon plugin inventory and `daemon status` |
| [0035 Host-Scoped Devices](0035-macos-app-devices.md) | native macOS apps as devices of their own, the host/scoped-device overlap and claim rule, concurrent app sessions, and `macos-app` lease claims |
| [0036 Bounded Composite Resource Admission](0036-bounded-composite-resource-admission.md) | resource operations, nested tests, session disposal, and claim recovery inside bounded batch/replay steps |
| [0037 Web Session Devices](0037-web-session-devices.md) | web sessions as devices of their own, the session name rule, the `p_`/`t_` backend key and tenant isolation, and first-open locking for web |
| [0038 Snapshot capture source routing](0038-snapshot-capture-source-routing.md) | the source router for multi-source owners, one fallback, refusal scopes, surface proof, and the producer registry |
| [0039 Pre-dispatch admission](0039-pre-dispatch-admission.md) | one admission step for resolved-target input: ordered typed checks, one request-bound wait loop, one evidence path, no extra reads for an idle target except the iPhone and iPad touch receiver hit test |
| [0040 Daemon ownership and request state machines](0040-daemon-ownership-state-machines.md) | lifetime-scoped authority, lease expiry and settlement, device claims, request locks, session visibility, and producer-owned outputs |
| [0041 Credential Transport](0041-credential-transport.md) | URLs that receive a first-party credential, the HTTPS-or-loopback admission rule, `AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT`, the supported remote setup, upload tickets, proxy upstreams, and redirects as a credential concern |
| [0042 Cloud sessions through installed plugins](0042-cloud-sessions-through-installed-plugins.md) | the two cloud session routes, package-name plugin selection, `hostedAttachment`, the private attachment sidecar, renewal by booking id, and the vendor-neutral core |
| [0043 Route-owned Android helper sessions](0043-route-owned-android-helper-sessions.md) | adb route ownership of helper state, operation-local route-less providers, managed tunnel alias exclusion, typed session send outcomes, the per-launch byte check and its frequency, owner-bound teardown, and when a ready session skips the install check |

ADRs record rationale.
The registries and gates they describe are the current source of truth.
If prose and a registry disagree, the registry takes precedence.
The ADR then needs a follow-up.

Use these shape conventions to keep ADRs inexpensive to consult:

- **Put normative rules first.** Put Status before a terse "Rules at a glance" summary.
  The summary lets readers stop there.
  Put full contracts and rationale below it.
- **Retain rationale and rejected alternatives.** They prevent repeated discussion of settled decisions.
  Put them below the summary.
- **Process history is deleted once complete.** Keep completed migration plans, per-step implementation tables, and point-in-time status logs only in git history.
  In Status, keep one line that states this deletion.
  In Status, also keep any accepted waiver or evidence gap that is still relevant.
- If a gate enforces a rule, retain its rationale and a gate pointer instead of repeated rule details.
