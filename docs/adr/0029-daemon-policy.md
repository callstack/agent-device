# ADR 0029: Daemon Policy — Operator Rules Every Admitted Request Obeys

## Status

Accepted (2026-09-29). Amended (2026-11-04): `devices.allow` admits web session devices like app devices (ADR 0037).
Amended (2026-11-14): plain close skips a denied implicit stop of a local simulator or emulator that this session's `open` booted (#4162).
Amended (2026-11-20): a failed `open` stops the emulator its own host launched, and a denied `device-shutdown` keeps that launch running and reports why (#4764).
Amended (2026-11-21): the emulator host gates its own `terminate` with the capability gate, and the daemon's launched-process stop uses the request-level `deviceShutdownDenied` answer, so readiness keeps its launch when policy denies `device-shutdown` (#4863).
Amended (2026-11-22): before a boot that failed stops the emulator it launched, the owning `open` answers whether another session or claim already holds that device, and a held emulator stays running (#4867).
Amended (2026-12-19): every daemon route that can stop its own failed local emulator launch stops it through the stop its request composes, which answers ownership under one hold of the device's claim lock before it signals, so a launch another client took is never signalled whichever route's boot failed; a boot with no composed stop keeps its launch (#4993).

## Rules at a glance

1. A **daemon policy** is one declarative JSON file selected by `AGENT_DEVICE_DAEMON_POLICY`.
   The daemon loads it once at startup and never reloads it.
   If the file cannot be read or validated, the daemon cannot start.
2. Policy applies to **every admitted daemon request**, regardless of transport.
   It belongs to the daemon instance, not request origin.
3. Policy is enforced at three points, each below the one before:
   - **Request gate:** `createRequestExecutionScope` refuses denied commands and `batch` requests with denied steps.
     It refuses `close --shutdown` when policy denies `device-shutdown`.
     It refuses explicit `--udid`/`--serial` values outside device scope.
     `batch` steps and `replay` actions re-enter this function and receive the same checks.
   - **Device scope:** before gateway binding, request runtime bindings refuse resolved devices outside scope.
     Inventory lists only allowed devices, including for `devices` and device selection.
   - **Capability gate:** the device-shutdown host capability refuses shutdown from every command.
     The only exception permits Apple readiness to roll back a Simulator boot started and then canceled by the same request.
     That Simulator was not previously running.
     A plain close of a local simulator or emulator booted by this session's `open` skips the denied implicit stop, succeeds, and reports the kept local device.
     A failed `open` that launched a stopped emulator, published no session, and whose discovery named the serial stops that launch through the launched-process owner, and asks nothing of the host when policy denies `device-shutdown`: the emulator stays running and the open's error reports `kept_running` with `failedOpenEmulatorCleanupReason: 'daemon-policy-denied'`.
     The host that launched an Android emulator applies this gate to its own terminate of that process, whichever request asked, so a boot that failed and a canceled boot both keep their launch running under a denied policy and report their own failure.
     A boot that resolved the emulator's serial settles that launch only through the stop its request composes: under one hold of the device's claim lock — the lock `acquireDeviceClaim` writes a claim under — the stop answers whether another session or device claim already holds the device, and runs the request's bound host stop only on the answer that nothing does, so no owner can be recorded for the device between the answer and the signal. A held device is never signaled, whichever route's boot failed and whichever reason failed it. The host's stop signals only while the recorded start time and the launched AVD both still name the process, and a launch is reported stopped only on that proof: an unrecorded pid, a start time never read, or a process that survived keeps the launch and reports it. Every daemon route that can launch a stopped emulator and then fail composes that stop — `open`, `boot`, app deployment, `install_from_source`, `push`, `apps`, `appstate`, and `doctor` — and a boot with no composed stop keeps its launch: stopping requires that proof. The generic device-ready wait and `close`'s ensure-ready wait on the device the request resolved and launch none — readiness keeps a serial-addressed emulator on that serial, waiting for it to boot, instead of discovering it by AVD name and cold-launching a replacement when it leaves inventory between reads — so they compose none. An ownership answer that cannot be read keeps the launch and reports it. A boot that failed before discovery named a serial keeps its launch: ownership is recorded under the serial, and naming one after the fact would settle the stop on an inventory pass the failed request's own signal can only fail — and one a hidden claimed launch beside a visible same-exact-name emulator defeats — so the deferral is recorded in the `android_emulator_launch_stop_deferred` diagnostic (#5759). The known gap this rule accepts: the failed request keeps its launch running and holds no session for it, so the request's `close` cannot reach it; another client may have claimed the device in the meantime, so shutting the emulator down manually requires first checking that no other session or claim holds it.
     A `close --shutdown` the caller asked for fails like any other denied request.
4. Denials use `UNAUTHORIZED`, `details.reason: 'DAEMON_POLICY_DENIED'`, `retriable: false`, a hint, and the policy digest.
   They include `rule`: `command`, `device`, `capability`, or `lease`.
   They never expose the policy's host path.
5. The daemon publishes its policy digest in `daemon.json`.
   A client that names a policy refuses to reuse a daemon that enforces a different policy or no policy.
   A client that names no policy reuses the daemon, whatever policy the daemon enforces.

## Policy shape

```json
{
  "version": 1,
  "devices": { "allow": [{ "udid": "8F1C…" }, { "serial": "emulator-5554" }] },
  "commands": { "deny": ["boot", "shutdown"] },
  "capabilities": { "deny": ["device-shutdown"] },
  "leases": { "require": "macos-app" }
}
```

- `devices.allow` identifies devices that the daemon may bind.
  If absent, every device is allowed.
  An allowed Mac also admits its app devices (ADR 0035).
  An allowed app device id (`<mac id>:app:<bundle id>`) admits that app alone; loading lowercases its bundle part.
  Inventory then lists its Mac so that selection can derive the app device, but binding the Mac stays denied.
  The same rule holds for web: an allowed web host also admits its web session devices, and an allowed web session device id (`<web host id>:session:<backend key>`) admits that session alone, never its host or the host's other sessions.
  The key is `p_<name>`, or `t_<tenant hash>_<name>` under tenant isolation (ADR 0037).
  App name resolution on a Mac the policy does not allow reports no installed apps: it returns only an allowed app device, so a missing app and an app the policy does not allow both leave the Mac selected, which binding denies.
- `commands` contains exactly one of `allow` or `deny`.
  The command registry determines applicable daemon commands and names, without a manual list:
  - Public commands use their own names.
  - Internal commands with platform execution use their `catalog.servesPublicCommand` name when present.
    For example, `install_source` uses `install-from-source`.
    Otherwise, they use their own names, such as Maestro flows' `runtime`.
  - Rules do not decide internal commands without platform execution.
    These commands (leases, `human_control`, and session bookkeeping) are protocol plumbing.
  - Rules decide every other name, so an allow list fails closed for it.
  Load-time validation checks names against this vocabulary.
  It refuses local-cli names such as `react-devtools` because they execute in the client.
  With `allow`, commands added by later upgrades are denied by default.
- `capabilities.deny` denies operations regardless of the command that reaches them.
  Currently, `device-shutdown` is the only capability.
- `leases.require` accepts only `macos-app`.
  Each request must have `macos-app` lease admission and pass its command allow list under ADR 0007.
  This includes commands otherwise exempt from lease admission.
  Of those exempt commands, only `lease_heartbeat` and `lease_release` pass.
  A request without a lease is refused with `rule: 'lease'` instead of unleased admission.
  Hosts that confine clients to `macos-app` leases set this requirement.
  A client therefore cannot discard its lease to reach the desktop.

Unknown keys are errors.
A misspelled rule cannot silently remove a restriction.

## Context

`agent-device proxy` and hook-authenticated HTTP daemons expose host devices to remote agents.
Operators need to confine a remote agent to one simulator and prevent the agent from shutting down that simulator.
The HTTP auth hook, `AGENT_DEVICE_HTTP_AUTH_HOOK`, sees every top-level RPC and could refuse commands.
It cannot correctly own operation policy for these reasons:

- Internal `batch` steps and `replay` actions never pass the HTTP edge again.
  `shutdown` supports batch execution.
- The daemon resolves names such as `--device "iPhone 16"`.
  The HTTP edge sees only the name.
- `close --shutdown` and lifecycle close reach the same shutdown capability as `shutdown`.

## Decision

The daemon owns operation authorization beside the constrained request admission, device binding, and host capability.
The HTTP auth hook retains authentication and tenant attestation.

### Why the policy ignores request origin

Remote requests carry `internal.publicNetworkOnly`.
`replay` and `test` manually copy it to child requests.
An origin-based policy inherits this propagation risk.
A child that loses the marker would escape policy.
A daemon-wide policy requires no propagation.

An operator needing unrestricted access runs `simctl`/`adb` directly.
Alternatively, the operator starts a daemon with another `--state-dir` and no `AGENT_DEVICE_DAEMON_POLICY`.
A separate state directory alone still loads the policy selected by the environment.

### Why three enforcement points

The request gate produces an early, specific error before locks or device resolution.
It cannot see the device behind a name or anticipate every future shutdown command.
Device scope sees the resolved device on every binding.
The capability gate sees every shutdown.
Each later point is the backstop for the earlier point.
A new command or flag therefore cannot evade policy through another route to the operation.

### Why fail closed and never reload

Startup without the operator's policy or a policy replacement mid-session would make every earlier admission decision stale.
The daemon loads the policy once and refuses to start on an invalid file.
Thus a running daemon has exactly one policy.
Its digest identifies that policy.

## Consequences

- A five-line file can restrict a remote daemon to one simulator and deny shutdown.
- Sessions, leases, and claims retain their semantics.
  Policy only removes options.
- RPC cannot yet inspect policy.
  Agents receive policy information through denials with the rule and a do-not-retry hint.
- Lease allocation outside device scope is not refused during allocation.
  Device scope refuses the first request that binds that device.
- Startup/shutdown recovery of daemon-owned durable resources is not request work and has no device scope.
  These resources include app-log processes, device claims, and session teardown.
  Refusal would retain the processes and claims that recovery must release.
  Recovery acts only on records in the daemon's own state directory.
  The capability gate still applies, so recovery cannot shut down devices.
- `AGENT_DEVICE_DAEMON_POLICY` configures daemons started on this host.
  Clients using `AGENT_DEVICE_DAEMON_BASE_URL` or `connect proxy` neither send nor verify it.
  The remote host operator owns remote daemon policy.
  Publication of the digest through `/health` for remote verification requires a later daemon wire change.
- Invalid-policy startup errors name the policy path on daemon stderr.
  Only the initiating host process receives this output.
  The operator needs the path to repair the file.
  Request denials never name it.
- A local caller that triggers takeover starts the replacement daemon with its own environment.
  For example, it may request transport absent from the running daemon.
  If that caller names no policy, its replacement has no policy.
  Remote clients use only HTTP and cannot trigger takeover.
  Local callers are the operator's own processes.

## Rejected alternatives

- **Policy in the HTTP auth hook or proxy.**
  Both see only top-level RPCs; see Context.
- **Per-request or per-tenant policy.**
  This first requires authenticated identity.
  An authenticating front end can add per-user rules on top of this per-daemon policy.
  This per-daemon policy is the floor.
- **A programmatic policy module: deferred.**
  If added, it must decide at the same three points, not at the HTTP edge.
