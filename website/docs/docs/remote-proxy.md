---
title: Remote proxy
description: Run agent-device on a Mac with simulator or device access and control it from another machine through an HTTP tunnel.
---

Use `agent-device proxy` when the machine running your agent cannot access the iOS simulator, Android emulator, or physical device directly, but another Mac can. The proxy runs on the device host, fronts the local daemon over HTTP, and lets a remote `agent-device` client call it through cloudflared, ngrok, or another tunnel.

The proxy authenticates clients with a bearer token. You do not need `agent-device auth`.

If the local daemon exits after an idle period, the proxy starts a replacement before forwarding the next authenticated request. An authenticated health check can start the replacement. An anonymous health check cannot.

## Start the proxy on the device host

On the Mac with simulator or device access, start a tunnel to the proxy's local port and keep that terminal open:

```bash
cloudflared tunnel --url http://127.0.0.1:4310
```

For ngrok, use `ngrok http 4310` instead.

Read the public HTTPS origin printed by the tunnel. In a second terminal, start the proxy with that origin, replacing `https://example.trycloudflare.com` with yours:

```bash
agent-device proxy --port 4310 --public-origin https://example.trycloudflare.com
```

**Set `--public-origin` when the tunnel terminates TLS.** It gives direct-upload tickets the tunnel's HTTPS origin. Without it, the client does not use the plain HTTP ticket (unless `AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT=1` is set) and uploads through the HTTPS daemon URL instead. Older clients send that upload over plain HTTP. Use the scheme, host and optional port, without the `/agent-device` path. If the tunnel URL changes, restart the proxy with the new origin.

The command prints the local proxy URL and a `daemon auth token`. Keep the token secret: anyone who has it can control the daemon behind the proxy.

The token authenticates the machine that connects, not each agent. Every agent that shares the token can reach the proxy, but a leased session accepts only requests that send its lease id. `open` saves that id in the connection `connect proxy` made, so run every command through that connection with the same `--session`. A request that sets only `--tenant` and `--session` fails with `UNAUTHORIZED` and reason `LEASE_SESSION_MISMATCH`. If you put your own host in front of the proxy for several clients, authenticate each client there.

By default the proxy binds `127.0.0.1`. Use `--host 0.0.0.0` only when you want the proxy reachable from the host network.

Reach the proxy from another machine over an `https://` tunnel URL, or forward a local port with `ssh -L 4310:127.0.0.1:4310 <host>` and connect to `http://127.0.0.1:4310`. Agent-device 0.22 refuses to send the token over plain HTTP to a non-loopback host and returns `details.reason: "insecure_credential_transport"`. `AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT=1` in the client's environment allows plain HTTP. See [Remote access](./security-trust.md#remote-access).

### Keep the proxy available between requests

The proxy starts or reuses a daemon once, at startup. By default, the daemon exits after five idle minutes. Polling `/health` does not reset that timer. The daemon can also time out while the proxy is still receiving a long upload. If the daemon exits, the proxy keeps listening, but `/agent-device/health` can return HTTP 500 and clients can report `Remote daemon is unavailable`.

For a long-running proxy, disable idle exit on the device host when starting a **new daemon**. Use a dedicated `--state-dir` with no daemon running in it. A reused daemon keeps its original timeout. For example, replace the proxy command above with this one, using your tunnel origin.

```bash
AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS=0 agent-device proxy \
  --state-dir "$HOME/.agent-device-remote" --port 4310 \
  --public-origin https://example.trycloudflare.com
```

If the daemon already exited, restart the proxy and reconnect with the token it prints. Disabling idle exit leaves lease expiry unchanged.

## Connect from the agent machine

On the machine running the agent, connect to the public tunnel URL with the `/agent-device` base path and the printed token. The connection profile stores only routing metadata, never the token, so export the token once and every command in the shell picks it up. Name the session the same way:

```bash
export AGENT_DEVICE_DAEMON_AUTH_TOKEN=<token>
export AGENT_DEVICE_SESSION=checkout-agent
agent-device connect proxy --daemon-base-url https://example.trycloudflare.com/agent-device
agent-device devices --platform ios
agent-device open MyApp --platform ios
agent-device snapshot --platform ios
agent-device close
agent-device disconnect
```

Every command on a proxy connection that takes a session must name it, with `AGENT_DEVICE_SESSION`, `--session <name>`, or a `session` in your config. The same applies to every device-cloud connection. A command that names none fails with `INVALID_ARGS` and `details.reason: "REMOTE_SESSION_REQUIRED"`, and sends nothing to the proxy. It never falls back to the connection that another agent on the same machine saved last. This includes `connect proxy` and `open --remote-config <file>` with a proxy profile. The client and run that the proxy leases under come from the session name, so two agents with different names never share a lease.

The daemon enforces the same rule for direct RPC callers. An `agent_device.command`, `agent_device.install_from_source`, or `agent_device.lease.*` request that would allocate, use, or release a lease from a lease provider fails with the same reason before anything is allocated or dispatched if it names no session. A request names no session when its `session` param is missing or blank. An `agent_device.command` request also names none when `meta.sessionExplicit` is `false` and no `flags.session` is set, and an `agent_device.lease.*` request when its `sessionExplicit` param is `false`. `agent_device.install_from_source` reads only `session` for this rule. `createAgentDeviceClient` sends that fact when you do not pass `session`. Requests with no lease provider keep their default session. On a leased session, `agent_device.install_from_source` also needs the `leaseId` param.

`--daemon-auth-token <token>` works instead of the environment variable, but it authenticates only the command you pass it to. Later commands need the token again through the environment variable, a `daemonAuthToken` entry in your remote config profile, or the flag on each command.

`connect proxy` stores the proxy profile and client identity. `open` leases the device for you, and the lease expires after five minutes without commands. A lease allocated directly over the RPC without `ttlMs` gets the daemon's one-minute inactivity default instead. Either window starts when allocation completes, not when it was requested. `close` releases the active session and its device lease, unless the lease was allocated with `retainOnClose`; only `leases.release`, expiry, or daemon shutdown ends that one. The reply to any request that closed a session lists the leases it ended in `endedLeases`, as `{ leaseId, outcome: 'released' }`. This covers `close`, a `batch` with a close step, and a `replay` or `test` script that closes, as well as the session cleanup `test` runs after each script. A successful reply has the field in `data`, and a failed one has it in `error.details`. A gateway in front of the daemon reads the lease end from that reply. When the reply names the stored lease, the CLI forgets it, so the next `open` leases a device again. It still sends the ended lease id on `artifacts`, so files the daemon kept for that lease stay listed. `disconnect` clears local connection state.

Without `--udid` or `--serial`, `open` does not pick the device on the agent machine: it sends `--platform`, `--target`, and `--device` with the lease request, the daemon behind the proxy picks a matching device, and later commands use the device the lease names. The device therefore does not need to exist before `open`, which lets a service in front of the daemon create or choose it at that point. While that lease is active, an `open` that names a different device is refused instead of running on the leased one; close the session first, or run `connect --force` to start over. An existing lease that names no device, such as one supplied through `leaseId`, is refused with reason `LEASE_SCOPE_MISMATCH` and left active.

`open` names each new lease with an id it makes (32 lowercase hex characters) and sends it with the allocation, so a host in front of the daemon knows the lease id before the daemon allocates. A direct `agent_device.lease.allocate` RPC can pass `leaseId` (32 to 128 random hex characters; a shorter id fails with `INVALID_ARGS` and reason `LEASE_ID_TOO_SHORT`) the same way; repeating the id of a live lease returns that lease when the retry carries the same tenant, run, client, lease backend, and provider, and either names no device or the device the lease binds, so a retry after a lost reply does not allocate a second one. A retry without `ttlMs` keeps the lease's window. A retry that changes any of those fields is refused like any other reused id. The id identifies the lease: one run can hold several leases, and an allocate that repeats the tenant, run, backend, provider, device, and client of a live lease without sending that lease's id is refused with `DEVICE_IN_USE` and reason `DEVICE_LEASE_BUSY`. It returns no lease id. Keep the id the first reply gave you and send it on every retry; an older daemon answers a label-only repeat with that run's lease. Any id this daemon has already given another lease, active or ended, is refused with `INVALID_ARGS` and reason `LEASE_ID_IN_USE`, and without one the daemon makes the id.

Several agents can share one proxy, and one machine, when each names its own session and follows the same `connect proxy`, `open`, commands, `close`, and `disconnect` flow. A busy device error means another agent holds the device until it closes its session or its lease expires.

Do not put the proxy endpoint, token, tenant, or provider fields in `./agent-device.json`: repository
configuration accepts only project-safe automation defaults. Set the endpoint and token with `connect proxy`, user
config, an explicit `--config` file, or protected CI environment variables.

## Lease by device spec

A service in front of the daemon, such as simlock, can also pick the device by OS version, Android image tag, iOS simulator mode, saved device state (baseline), required slim simulator features, and physical or virtual class. Pass `--os <version|range>`, `--image-tag <tag>`, `--device-mode <slim|full>`, `--device-baseline <name>`, `--device-needs <feature,...>`, or `--physical` to `open`, `install`, `reinstall`, or `uninstall`, and the CLI sends them with `--platform`, `--target`, and `--device` on the lease request. A non-blank `osVersion`, `imageTag`, `deviceMode` or `deviceBaseline` and `physical: true` name a spec key and are sent as given. An empty or blank string and `physical: false` name nothing, from the CLI, the SDK, or MCP. A value of another type (for example `physical: "yes"`) fails with `INVALID_ARGS` and `details.reason: "device-spec-invalid"`. The service validates the values themselves (for example, Android `--os` is an API level). `connect proxy` stores the spec keys it names as defaults like `--platform` and `--device`. `install-from-source` also allocates through the proxy, but takes no spec flags. `--target` stays the device class selector.

```bash
agent-device open MyApp --platform ios --device "iPhone 17 Pro" --os ">=26"
agent-device open MyApp --platform android --os 34 --image-tag google_apis_playstore
agent-device open MyApp --platform ios --physical --os 18.6.2
agent-device open MyApp --platform ios --device-mode full
agent-device open MyApp --platform ios --device-needs push,contacts
agent-device open MyApp --platform ios --device-baseline logged-in
```

| Flag | Key on `agent_device.lease.allocate` | Type |
| --- | --- | --- |
| `--os <version\|range>` | `osVersion` | string |
| `--image-tag <tag>` | `imageTag` | string |
| `--device-mode <slim\|full>` | `deviceMode` | string |
| `--device-baseline <name>` | `deviceBaseline` | string |
| `--device-needs <feature,...>` | `deviceNeeds` | array of strings |
| `--physical` | `physical` | `true` |

With `--device-needs push,contacts`, the CLI sends `["push", "contacts"]` so a slim simulator keeps those services running. The backend validates the feature names. An empty list requests no features. The order of the names does not affect lease reuse.

With `--physical`, the service leases one of the real phones enrolled with it instead of a simulator or emulator.

A service that honours the spec returns the granted device on the lease as `lease.device`: `model`, `osVersion` (the exact OS granted), `imageTag` and `baseline` (`name` and `version`) when they apply, and `physical`. `open --json` prints it under `lease.device`. A service can also report the granted simulator mode there as `deviceMode`. A lease that reports `slim` for `--device-mode full` fails the command with reason `device-spec-unsupported`, and is released unless the daemon explicitly reported `created:false` (reuse). `slim` is best effort, so a `full` simulator can serve `--device-mode slim`. A lease that reports no mode is accepted, so `--device-mode` needs a service that supports the key: one that ignores it and reports no mode leases its default mode without an error.

`--device-baseline <name>` asks the service to restore a saved, prepared device state on the leased device. It is unrelated to `diff screenshot --baseline <file>`. The service reports the restored state as `lease.device.baseline` (`name` and a positive integer `version`). A new lease whose `baseline.name` is not the requested name fails the command with reason `device-spec-unsupported`, and is released unless the daemon explicitly reported `created:false` (reuse).

The daemon itself cannot pick a device by these keys, so it refuses a named key instead of ignoring it. A local daemon, or one behind a plain `agent-device proxy`, fails such a request with `UNSUPPORTED_OPERATION`, `details.reason: "device-spec-unsupported"`, and `details.keys` naming the keys it got, and records no lease. When a service returns a lease without `lease.device`, the service did not understand the spec. The CLI discards that allocate response and fails with `UNSUPPORTED_OPERATION` and `details.reason: "device-spec-unsupported"`. It releases a discarded lease unless the daemon explicitly reported `created:false` (reuse). This also applies when a grant conflicts with `--udid` or `--serial`, or when a keyless lease is replaced by the locally selected device. `details.released`, when present, reports whether the lease was released. If release throws while discarding a refused or conflicting allocation and the daemon confirmed `created:true`, the command retries that release once. A retry that releases the lease records `released:true`. Keyless fallback stops if discarding the replaced lease throws, to avoid leaving an unnamed lease while allocating another. A failed discard or rollback uses one `details.leaseRollback` shape: it names the lease and carries `released: false`, reason `LEASE_RELEASE_FAILED`, and the release error alongside the original command error. An older daemon that omits creation evidence still has refused or replaced leases released. Once its grant is bound, a later preparation failure leaves that unrecorded lease until expiry because rollback requires `created:true`. While a lease is active, a later command that names a different value for any spec key fails with reason `CONNECTION_DEVICE_CONFLICT`; a key the command leaves out keeps the lease's value. Run `connect --force` to lease by another spec.

## Download captures

Remote screenshots, recordings, performance captures, and trace logs use generated output paths on
the daemon. When you specify an output path through the CLI, SDK, or MCP, it selects the download
destination on your machine.

For a recording, `record stop ./out/demo.mp4` downloads the video to `./out/demo.mp4` and any
gesture telemetry to `./out/demo.gesture-telemetry.json`. If you omit the path on `record stop`,
the client saves the files in the working directory and warns. Only the file name from
`record start` carries over in that case. For chunked Android recordings, only the first chunk
uses the requested path; later chunks are saved in the working directory with a warning.

A `trace stop <path>` or `perf ... stop --out <path>` download uses its own path; the path of the earlier `start` does not carry over, and without one the file goes to the working directory under a generated `trace-<uuid>` or `perf-<uuid>` name. A trace gets `.log`. A perf download gets a suffix only when the command names it: `.json` for a CPU profile report, `.tar.gz` for an xctrace capture, or `.perfetto-trace`, `.perf.data`, `.hprof`, `.memgraph`, or `.txt` (`memory-report`) for an explicit `--kind`; otherwise the file has no extension. Direct RPC callers receive artifact IDs and download each result with
`GET /artifacts/<id>` using the same authentication. For an artifact from a leased session, also
send the lease id in the `x-agent-device-lease-id` header: without it, `GET /artifacts` does not
list the artifact and the download fails with `UNAUTHORIZED` and reason `LEASE_OUTPUT_MISMATCH`.
The same header is required to read the diagnostics record of a request on a leased session.
This holds after the session closes, for as long as the daemon keeps the file.
An artifact belongs to the tenant and lease of the request that produced it. For a capture that a
later request stops, such as a trace or a performance capture, that is the request that started it.
Use the same tenant and lease to stop, report, and download a capture. Another lease gets
`UNAUTHORIZED` and reason `LEASE_OUTPUT_MISMATCH`. Another tenant gets `UNAUTHORIZED` and reason
`TENANT_OUTPUT_MISMATCH`. An artifact or upload made without a tenant is
available only to a request without a tenant.
Each tenant can hold at most 32 uploads that no command has used yet. All uploads made without a
tenant share one limit of 32. Another upload fails with reason `UPLOAD_LIMIT_REACHED` until one is
used or expires.

Stop and download remote recordings before restarting or upgrading the daemon.
The download IDs expire when the daemon stops.
If `record stop` returns `LEASE_OUTPUT_MISMATCH` for a recording started before an upgrade or
completed during recovery, check the daemon host for the finished files.

By default, artifacts leave the inventory after download or after 15 minutes.
`AGENT_DEVICE_RETAIN_ARTIFACTS` keeps downloaded artifacts in inventory until expiry. Downloads already in progress
can finish before their files are removed, including overlapping downloads of a directory archive.
Closing the HTTP connection cancels that download, including directory archive preparation.
Other downloads waiting for the same archive can still finish. You can retry a cancelled download
while the artifact remains in inventory.
Each download has a 15-minute maximum lifetime. When it reaches that limit, the daemon cancels it
and cleans up after its pipeline stops.

Outside a macOS app lease, a fresh `open --save-script=<path>` records the session to a file on
your machine. Each response that records an action returns a `session-script` artifact, and the
client replaces the file with it. `close` returns the final script. The client writes only to the
path that its own `open` named. If the file already exists, `open` fails unless you pass `--force`.
The daemon must report the `script-artifacts` capability in its `/health` response; through a
proxy, the upstream daemon's health response must report it. Otherwise `open --save-script` is
refused before the session starts.
A session that another process closes keeps the version from the last recorded action.

A script version that is not delivered never fails the command that recorded it. The daemon may
fail to write it, or this machine may fail to download or save it, for example when it is larger
than 8 MiB. The command still succeeds, and the file may keep the previous version; the next recorded
action or `close` delivers the full recording again. If `close` cannot deliver the final script,
the session still closes and the file keeps the version from the last action. Every result that
recorded a version discloses it: the CLI prints a warning and carries a typed
`scriptDeliveryFailure` in `--json`, and the SDK and MCP results carry the same field.

Remote `session save-script`, `close --save-script`, `replay --save-script`, and `--save-script` in
batch steps are refused. A remote `batch` updates your file once with the recording from its
completed steps, including the final script when a step closes the session. If a step fails, the
batch keeps that error and delivers the recording from earlier completed steps. Delivery failures
add `scriptDeliveryFailure` and a warning, and your file may keep its previous version.

Direct RPC callers send `saveScript: true` with a random `meta.scriptPublicationId` of 16 to 64
letters, digits, or hyphens. Each script artifact carries that `scriptPublicationId` and a
`scriptRevision` that grows with each version. For a single command, download the artifacts by ID
and keep the newest. For a batch, read `scriptDeliveryReceipt` from `data` on success or
`error.details` on failure: it names the `publicationId`, the optional newest full-script `version`,
the optional `close.step` (a 1-based position in your submitted plan), and any typed `failures`.
Download only that version, validate the close against your plan, and report the failures; do not
derive delivery from step results.

Remote requests ignore `meta.cwd`. They refuse host tooling paths and `--launch-console`
with reason `REMOTE_HOST_INPUT_DENIED`. They also refuse daemon host paths as `install`
and `reinstall` binaries, `push` payload files, and xctrace template files. `open` targets and launch
URLs cannot use the `file:` scheme. Remote web browser use is refused, so run web sessions locally. Upload binaries with the
client, send `push` payloads as inline JSON, and name xctrace templates. Omit these inputs, or use a local daemon for
host tooling. Test suite artifacts also use a daemon-chosen output root.

## Human takeover

With a remote device already leased by `open`, pause mutations through the same connection:

```bash
agent-device takeover --session remote-session
```

The command runs in the foreground and keeps the hold until you press Ctrl+C. While it holds,
state-changing commands fail with `DEVICE_IN_USE` and `details.reason: "human_control_active"`.
Snapshots, screenshots, selector reads, logs, and other read-only diagnostics still work, the agent
session stays open, and its lease does not expire from inactivity. The hold activates after
mutations already in progress finish. To check or recover a hold, run `takeover status` or
`takeover release <hold-id>` with the same session.

If the `takeover` process disappears, its hold expires on its own. When the last hold on the device
is released or expires, the lease's inactivity window starts over. A tenant can change only the
holds owned by its own lease.

If the requesting connection disconnects while the hold waits for those mutations, the pending hold
is removed and never activates. This applies to both tenant RPCs and host PUTs. An active hold lasts
until its TTL runs out or you release it.

Lease-owner operations use ordinary `agent_device.command` RPCs at `POST /rpc`, with command
`human_control` and positionals `["list"]`, `["put", "<hold-id>", "{\"ttlMs\":15000}"]`, or
`["remove", "<hold-id>"]`. Supply the same tenant, run, client, lease, backend, provider, and device
metadata as other requests. The PUT payload contains only `reason` and `ttlMs`; the server derives
the target from the admitted lease. It rejects caller-supplied `scope`.

### Manage holds from the host

Automation on the device host can manage holds independently of a tenant. Read the daemon's `httpPort` and
`token` from `daemon.json` in its effective state directory, then use the loopback listener with
`Authorization: Bearer <daemon-token>` or `X-Agent-Device-Token: <daemon-token>`. An HTTP listener
is required. A tenant credential does not grant this capability.

```text
PUT    /admin/human-control/holds/<hold-id>
GET    /admin/human-control/holds
DELETE /admin/human-control/holds/<hold-id>
```

The host PUT body names the exact lease contention identity, including its backend and provider.
Use the lease's `deviceKey`, not a bare device ID or a display name:

```json
{
  "scope": {
    "backend": "ios-instance",
    "leaseProvider": "proxy",
    "deviceKey": "ios:mobile:<simulator-udid>"
  },
  "reason": "Human is using the VM console.",
  "ttlMs": 15000
}
```

Repeated PUT renews the hold. Omitting `ttlMs` keeps it until explicit release or daemon shutdown.
Tenant RPCs cannot modify host holds. Multiple holds can coexist; mutations resume only when all
holds on the device end.

Holds, like leases, do not survive a daemon restart. Reconnect and put the hold back before a
person continues on the device. Takeover requires a device-scoped remote lease; it does not fence
off devices across local daemons on the same host.

### Lease one macOS app to a client

A host can hand a client one macOS app instead of a device. A `macos-app` lease names that app by
bundle id, optionally pinned to one process (`<bundleId>@<pid>`). Only the host allocates it, on the
same loopback listener and daemon token as host holds; a tenant `lease_allocate` for `macos-app` is
refused:

```text
PUT    /admin/leases/<lease-id>
GET    /admin/leases
DELETE /admin/leases/<lease-id>
```

```json
{
  "tenantId": "host-tenant",
  "runId": "run-1",
  "clientId": "client-1",
  "leaseBackend": "macos-app",
  "leaseProvider": "proxy",
  "deviceKey": "com.example.app@12345",
  "ttlMs": 300000
}
```

The lease id is 16 to 128 hex characters the host chooses. Repeating the PUT renews the lease; a PUT
that names another scope for an existing id is refused. The lease stays allocated across the
client's `close` unless the body sets `retainOnClose: false`, and DELETE revokes it at once. It
expires after `ttlMs` without a renewal or a client request, like any lease. A client heartbeat can
shorten that window but never extend it past the `ttlMs` of the last PUT. A client cannot release
it: `disconnect` drops only its local connection state, and a tenant `lease_release` is refused with
`MACOS_APP_LEASE_HOST_OWNED`. The lease ends by the host's `DELETE /admin/leases/<lease-id>`, by
expiry, by daemon restart, or when a session it holds closes and the body set `retainOnClose` to
false.

The client connects with a remote config that names the lease, and runs `open <bundleId>`:

```json
{
  "daemonBaseUrl": "https://<tunnel-url>",
  "daemonAuthToken": "<client-token>",
  "tenant": "host-tenant",
  "runId": "run-1",
  "clientId": "client-1",
  "leaseId": "<lease-id>",
  "leaseBackend": "macos-app",
  "leaseProvider": "proxy",
  "deviceKey": "com.example.app@12345",
  "platform": "macos"
}
```

Requests under a `macos-app` lease are limited to `open`, `close`, `snapshot`, `wait`,
`find`, `get`, `is`, `click`, `fill`, `press`, `type`, `focus`, `scroll`, `screenshot`, and `batch`,
plus the lease's own heartbeat; `doctor`, `devices`, `session list` and the other
inventory commands are refused too.
`open` and `close` accept only the leased bundle id, only the `app` surface is allowed, screenshots
capture only the app window, inputs that name a host path or a launch (`--save-script`,
`--launch-url`, `--launch-console`) are
refused, device selectors (`--udid`, `--serial`, `--device`, `--target`) are refused, `open` and
`batch` must carry `--platform macos`, every other command must run in the session `open` created for
the leased app, and a pid-pinned lease stops working when that process exits. `open`
requires the daemon to run the native macOS app backend (`AGENT_DEVICE_MACOS_APP_BACKEND=native`).
A refusal fails with `UNAUTHORIZED` and `details.reason: "MACOS_APP_LEASE_DENIED"`.

Responses under the lease name nothing else about the host. `open` omits the session state and log
paths and the device (`device`, `id`, `kind`), a failure omits `logPath` and `diagnosticsRecord` and
replaces host paths and the host name in its text with `<host-path>` and `<host>`, and a snapshot's
fallback screenshot path stays on the host; the screenshot arrives through the artifact route. The
request diagnostics route is not served to a tenant that held the lease, and a daemon started with
`leases.require` does not serve it at all.

These rules apply to requests made under the lease. To refuse requests that name no lease at all,
start the daemon with a policy that requires one (`leases.require`, below). The proxy token is shared
by every client of the proxy, so a host serving several clients through one proxy authenticates each
client itself and sets each request's tenant, session isolation, and lease before forwarding it.
Embedding `@agent-device/proxy` with its `authenticate` option does the tenant and session
isolation part: the proxy sends each client's requests as the tenant `authenticate` returns. A tenant id is 1-128 letters, numbers, dots, underscores or hyphens; any other id fails the request with a 500. On `/rpc` and `/rpc/checked` the proxy accepts only `agent_device.command` and the `agent_device.lease.*` methods, and refuses others with a 401. Upload tickets carry the client's own `authorization` and `x-agent-device-token` headers, or the `uploadHeaders` that `authenticate` returns, and never the daemon's token.

## Restrict what clients can do

Start the proxy with a daemon policy to confine every client to named devices and commands. The
daemon enforces the policy on every request, including `batch` steps and `replay` actions:

```json
{
  "version": 1,
  "devices": { "allow": [{ "udid": "<simulator-udid>" }] },
  "commands": { "deny": ["boot", "shutdown"] },
  "capabilities": { "deny": ["device-shutdown"] }
}
```

```bash
AGENT_DEVICE_DAEMON_POLICY=./policy.json agent-device proxy
```

- `devices.allow` lists the only devices clients can see (`devices`) or use. Use `udid` for Apple
  devices and `serial` for Android. With the native macOS backend, allowing the Mac also allows
  each app on it. To allow one app only, list its app device id, for example
  `host-macos-local:app:com.apple.textedit`. The Mac then appears in `devices`, but whole-Mac
  sessions stay denied.
- `commands` takes either `allow` or `deny`, not both. With `allow`, commands added in later releases
  stay denied. Some client-side tools reach the daemon through internal commands: allow `runtime` for
  Maestro flows, and `install-from-source` for remote installs.
- `capabilities.deny: ["device-shutdown"]` blocks `shutdown`, `close --shutdown`, and any other path
  that would shut the device down. A plain `close` whose own `open` booted a local simulator or
  emulator skips that implicit stop, succeeds, and warns that the local device is still running.
  Explicit `close --shutdown` fails with `UNAUTHORIZED` and `details.reason: DAEMON_POLICY_DENIED`.
- `leases.require: "macos-app"` (the only accepted value) refuses every request that is not made
  under a `macos-app` lease or that its allow list does not cover, including requests that name no
  lease and inventory commands such as `doctor` and `session list`.

The daemon reads the file once at start and refuses to start if it is invalid. If a daemon is
already running for the state directory with a different policy, the proxy refuses to reuse it;
stop that daemon first. A denied request fails with `UNAUTHORIZED` and
`details.reason: "DAEMON_POLICY_DENIED"`.

## What the proxy exposes

The proxy serves only the daemon HTTP contract: `/health`, `/rpc`, `/rpc/checked` (which requires the `x-agent-device-rpc-protocol` header), `/upload` plus resumable `/upload/*` routes, and `/artifacts/*`, with the same routes also available under `/agent-device/*`. Health checks are unauthenticated; command, upload, and artifact routes require the bearer token. `GET /artifacts` lists the caller tenant's downloadable artifacts. An entry has `sessionName` when the daemon registered it outside a request reply, for example a recording kept when its leased session ended. `session list` shows a leased session only to a request that sends its lease ID. Without tenant isolation, the proxy lists only sessions whose lease ID you send. See [session visibility](/docs/sessions#session-visibility).

The proxy passes the daemon's HTTP status through. Most failed upload and artifact requests answer
a JSON body `{ "ok": false, "error": "...", "code": "..." }`. When the daemon writes this body, it
also carries a `hint`, and `reason` when the error has one. An artifact, upload, or materialized-path
id that was already consumed, has expired, or never existed answers `404` with
`code: "COMMAND_FAILED"` and `reason: "RESOURCE_EXPIRED"`. A `/rpc` call that names the same id
answers `404` when it does not stream progress. A call that streams progress, as the CLI does
without `--json`, can already have answered `200`; its final envelope carries the failure.

Other failures answer a `4xx` or `5xx` status that depends on the route and the error. For example,
invalid arguments answer `400`, a bad token answers `401`, and a human-control hold answers `423`.
The proxy answers its own failures, such as an unreachable daemon, with `500` and no `reason`. The
daemon and the proxy share error codes. Read `code` and `reason` to interpret an error. Do not use
them to tell whether the daemon or the proxy answered.

The proxy checks the client token and forwards authorized requests with the local daemon token. Remote clients never see the daemon token.

Send the token in the `authorization` or `x-agent-device-token` header. The proxy then refuses a wrong token with `401` before it reads the request body. An `/rpc` caller that sends no token header, or a proxy with `authenticate`, must finish the body and authentication within 30 seconds. Otherwise the request fails with `401`. When the proxy's Node HTTP adapter answers before the body is complete, it closes the connection. The daemon closes an `/rpc` connection that has not passed authentication after 30 seconds. A daemon without an auth hook skips this limit when the header carries the daemon token. The daemon and the proxy each hold at most 16 unauthenticated `/rpc` callers at once. They answer another such caller with `503` and the retryable reason `remote_preauth_busy`. The daemon and the proxy's Node HTTP adapter then close the connection. Retry it after a short delay.

The proxy does not forward `/admin/*`, including human-control holds. A caller on the device host
must use the daemon's loopback port and local daemon token.

## Embed the proxy in your own gateway

`agent-device proxy` is also available as a library, `@agent-device/proxy`, for gateways that front
daemons on many hosts. It serves the same routes with the same token handling, but you choose the
transport on both sides: it answers standard Fetch API `Request` objects, so you can host it on
any HTTP server or carry requests over WebSocket, and it can reach the daemon through your own
tunnel instead of HTTP. See the
[package README](https://github.com/callstack/agent-device/tree/main/packages/proxy#readme)
for the API.

## Compatibility

By default, remote clients read `/health` before sending a command and compare the daemon RPC protocol version. A connection can skip that probe for standalone commands; see [Send standalone commands in one round trip](#send-standalone-commands-in-one-round-trip). Keep client and proxy versions close: patch-level differences usually work, and incompatible RPC protocol versions fail before any command runs.

### Send standalone commands in one round trip

Without the field, a command's dispatch makes two requests: `GET /health`, then `POST /rpc`. Uploads, artifact downloads, and lease calls are separate. Add `"daemonRpc": "checked"` to the remote-config profile to send that dispatch as one `POST /rpc/checked` instead. The proxy and the daemon behind it then check the RPC protocol themselves, after authentication, and refuse a mismatch with the same upgrade message before anything runs.

```json
{
  "daemonBaseUrl": "https://example.trycloudflare.com/agent-device",
  "daemonRpc": "checked"
}
```

Only `connect` turns the field on, and only when the proxy, and the daemon behind it, list `checked-rpc` in `capabilities` on `/health`. The proxy's `upstream` must be the daemon itself, not another proxy. The connection then records a fingerprint of that exact target, and a command sent to any other base URL reads `/health` first. Otherwise `connect` fails with `reason: "remote_checked_rpc_unsupported"` and `dispatched: "no"`: when a link lacks the capability, or when the profile resolves no daemon base URL. An unreachable `/health` fails with `remote_daemon_unavailable`. No flag or environment variable turns it on.

- A command on the lease the connection already holds can skip the lease heartbeat. Such a command still reads `/health` first, then sends on `/rpc`: `/health` says whether the daemon checks the lease when it admits the command (`lease-admission`). If the lease has ended, the daemon refuses the command before it runs, and the client allocates a new lease and sends the command once more.
- Lease allocate and heartbeat calls, and `install` or `reinstall`, still read `/health` first, so what follows must reach the daemon that holds the lease or the upload. A later command in the same process reuses that answer and its instance fences on `/rpc`, with no extra round trip.
- If the remote stops serving the route later, for example after a rollback, commands fail with `reason: "remote_checked_rpc_unsupported"` and `dispatched: "unknown"`. The client never resends them. Update the proxy and daemon, or remove `daemonRpc` and run `connect --force`.
- A 502, 503 or 504 answer to a checked request is not waited out or resent, because the command may have run. Only a connection attempt that timed out before it opened is retried, after `/health` answers again; a refused connection fails at once.
- Set it only when everything between you and the proxy forwards `/rpc/checked` and its `x-agent-device-rpc-protocol` header unchanged.

`/health` also reports `hostArch`, the native CPU architecture of the machine serving it: the one its simulators run by default, even when Node itself runs under Rosetta. Macs report `arm64` or `x86_64`; other hosts report `x86_64` for x64 and Node's `process.arch` name otherwise (for example `arm64`). The top-level value describes the proxy's own machine, so a client behind a proxy reads `upstream.hostArch` for the host that runs the simulators, for example to build only that slice of a simulator app. Older daemons omit the field. `leaseBackends` lists the lease backends the daemon admits (`macos-app` only on a macOS host); a host
checks `upstream.leaseBackends` for `macos-app` before handing out a macOS app lease, and older
daemons omit it.

```json
{"ok":true,"service":"agent-device-proxy","version":"0.21.39-dev","rpcProtocolVersion":3,"instanceId":"5f0c2d7e-8a41-4b7e-9c3a-2e6d1f4b8a90","hostArch":"arm64","upstream":{"ok":true,"service":"agent-device-daemon","version":"0.21.39-dev","rpcProtocolVersion":3,"instanceId":"b3e9a6c1-4d2f-4f8e-a0b7-7c5d9e1f2a34","hostArch":"arm64"}}
```

A remote request cannot use the managed browser on the daemon host, because that browser could reach the host's private network. A remote command that would use it returns `UNSUPPORTED_OPERATION` with `details.reason: "REMOTE_WEB_PUBLIC_NETWORK_UNENFORCED"`. `close` stays allowed. Automating public sites through a remote managed browser is intentionally disabled.

## Clean up

Run `agent-device disconnect` when you finish the remote session. Stop the tunnel and the `agent-device proxy` process only when the host should stop accepting remote clients. Restarting the proxy generates a fresh token unless you supplied `--daemon-auth-token` explicitly.

If you disabled idle exit, the daemon keeps running after the proxy stops. Once its clients have finished, stop it on the device host with the same state directory you used at startup.

```bash
agent-device daemon stop --state-dir "$HOME/.agent-device-remote"
```
