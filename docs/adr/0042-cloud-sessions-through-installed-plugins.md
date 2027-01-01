# 0042. Cloud sessions through installed plugins

Status: accepted (2026-12-01). Extends [0034](0034-provider-plugin-registry.md) and [0041](0041-credential-transport.md).

## Rules at a glance

- A cloud session has one of two routes: core drives a remote `agent-device-daemon`, or the installed npm package that the session names drives it.
- The client offers only what it can drive: `accepts` lists `agent-device-daemon` and each installed package whose provider contribution declares `hostedAttachment`. A package that declares `attachMode: 'direct'` is offered with `mode: 'direct'`. A package is offered only for the `platforms` it declares, and for iOS and Android when it declares none.
- Core owns the booking, the cloud account, the session lock, readiness, renewal, release, and the generation-specific daemon. The plugin owns its opaque `data` and the runtime that drives the booked device.
- Core names no vendor. No catalog flag, CLI literal, reason, or help text associates a product with cloud booking.

## Decision

The service selects a plugin by its canonical npm package name in `attach.plugin`. Core refuses versions, aliases, URLs, paths, and install specs. It never installs a package, imports one by a network-supplied name, or falls back to another claim. The selected package must declare exactly one provider contribution with `hostedAttachment`. A missing, inactive, ambiguous, or incompatible package fails with `cloud_plugin_required`. Publication in a release catalog plays no part.

Core validates the envelope before any plugin sees it: booking id, platform, a canonical `expiresAt` in the future, size and nesting bounds, and credential echoes. Core caps an `expiresAt` past the booking deadline at that deadline, because no command reaches the session after it. An attachment carries no service route outside `data`: the plugin reads its vendor URLs from `data` and validates their origin. A Revyl direct attachment can also carry `uploadUrlEndpoint` and `uploadToken`, a Router route for upload URLs with a token that only the Router accepts, and `installEndpoint`, a Router route for the install request that takes the same token. The plugin admits the pair only when both are present, and `installEndpoint` only with that pair. Each endpoint must be exactly that session's route on the pinned Router API origin. Revyl and the Router are trusted: the plugin pins each origin over TLS and takes the URLs the service supplies, and its echo check guards error text only. The plugin receives one typed `AttachmentInput`. `hostedAttachment.inspect` validates it without I/O and returns the target and a stable assignment identity built from nonsecret data. Core saves a hash of the assignment at connect and refuses a renewal that names another assignment, keeping the fence. `hostedAttachment.bind` builds the runtime from the input alone, without ambient credentials, network I/O, or allocation. The registry calls `bind` instead of `setup` and owns `shutdown` and `dispose`. An attachment daemon loads only the named package and never falls through to direct setup.

A hosted HarmonyOS session also needs the installed first-party `@agent-device/harmonyos` platform package. Before readiness or replacing an existing session, the CLI refuses a provider package that does not declare the platform. It then installs the HarmonyOS package when it is missing, and checks its provider binding and HDC toolchain. The provider requests that binding from the host. A platform-only registry selects the exact managed package, independent of the attachment input. It never loads another package claiming the family or passes the attachment to the platform. The provider runs the private HDC server of each lease under the supervisor that ADB leases use. The platform package only names the server command and binds its commands to the current endpoint.

The envelope stays in the session's private sidecar with its generation and a monotonic revision. Profiles, argv, environment, status, and receipts never hold it. The daemon receives only the nonsecret launch descriptor and reads the sidecar after it owns its registration.

Renewal runs only in `connect`, under the named connection lock, and at most once per run: when the credential ends within five minutes and before the booking deadline, or when a probe fails with the typed reason `cloud_attachment_token_rejected`. Core writes a refresh marker that fences every command, stops the generation's daemon, and then calls `GET /v1/sessions/<id>?attach=1`. It adds `attachMode=direct` when the package declares direct mode. It replaces the sidecar with the next revision, and the readiness probe starts a daemon on it. The fence stays until that probe and the target identity check pass; only the connect owner and its daemon pass it, and only after the replacement is saved. After issuance core never trusts the old credential again. A renewal before expiry that the service answers with `vendor_unavailable` or `client_upgrade_required` issued nothing, so core lifts the marker and keeps the saved revision. That refused reattach is the connect's one attempt: a later probe rejection surfaces the refusal instead of reattaching again. The next `connect` verifies a saved replacement that is still valid, and renews again otherwise. An authoritative end or an elapsed booking deadline answers `cloud_session_ended`.

A package can declare `hostedAttachment.keepsIdleDevice`. The launch descriptor then tells the daemon to keep the lease until the credential ends instead of for the idle window. Core already caps that time at the booking deadline, and renewing the credential does not extend the end of a running daemon. Without the declaration, a booked lease keeps the five-minute idle window.

The service can refuse a client that is too old for a request. It answers a create, a readiness check, or a reattach with `client_upgrade_required`. Core reports that reason with the server's explanation, or a generic one, and the upgrade command. Core withholds an explanation that repeats a credential. Core never parses a version out of the explanation.

A crashed or failed `connect` keeps its closing record, with the booking id and recovery key, until the release is confirmed. A later `connect` on that session name retries the release and books nothing before it is confirmed. It looks the booking up only with the original origin and account; under any other it refuses with `cloud_connection_credential_mismatch`. A confirmed cloud end is saved at once.

## Reason

Each provider needs one attachment format, and only its package can interpret it. One optional contribution member and a package-name selector let a new provider ship without a core change, while core keeps one implementation of booking, credential protection, and teardown.

## Rejected alternatives

- **A static vendor map in core.** Every provider would need a core release, and core would publish which vendors the service offers.
- **Credentials in the daemon environment.** Ambient variables mix with direct-account credentials, leak into child processes, and cannot carry a revision.
- **A module path or plugin id chosen by the server.** It lets the network direct local code loading. The installed package already names the provider.
- **An in-process `replace` through a daemon control call.** Stopping the generation's daemon is a confirmed quiesce that the existing stop identity already proves. A control call would add a second, unconfirmed fence.

## Consequences

- A renewal restarts the session's local daemon. Local handles rebind to the same booked device.
- SIGKILL cannot run `dispose`. The plugin stops attachment traffic at expiry, and server-side expiry bounds the remote lifetime.
- The wire format has no legacy decoder. Sessions booked with the earlier vendor-shaped format cannot be decoded.

Decision history: 2026-12-11, direct attachments. Core caps an `expiresAt` past the booking deadline instead of refusing it, because a direct credential can end up to five minutes after the deadline. A connect also renews a credential that ends within five minutes, because a direct credential can end hours before the deadline.

Decision history: 2026-12-12, the service route form (`proxyPath`) was removed. The service sends it to no vendor. Core refuses a saved attachment that still carries it and asks for a reconnect. Core also runs the plugin's `inspect` on the saved attachment before it binds a daemon or renews, so the plugin's own refusal and hint reach the user.
