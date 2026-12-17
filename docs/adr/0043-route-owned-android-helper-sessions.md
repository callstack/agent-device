# ADR 0043: Route-owned Android helper sessions

## Status

Accepted. Implementation is pending.

Process history is deleted once complete; git history keeps it.

This ADR amends [ADR 0002](0002-persistent-platform-helper-sessions.md) for Android. It changes when a failed session command may fall back, and it adds the ownership and install-check rules below.

## Rules at a glance

- An adb route owns its helper state: the verified install, the session, the backoff, the holds (operations that keep a session for their whole run) and the pending retirement (a helper release a teardown could not prove). Nothing is keyed by serial alone, except on an unknown route.
- A session send reports `notSent`, `sentUnknown` or `answered`. A host fallback or one-shot run is allowed after `notSent`, for every action, because no command byte was written. After any command byte was written, a mutation is never replayed.
- Only a launch checks the install. The check runs once per command, inside the functions that start a session or a one-shot run. Nothing else can start instrumentation.
- A command served by a ready session of the exact selected helper identity, on a known route, runs no install check. This includes captures.
- An unknown route keeps serial keying and never skips a check.

## Context

The helper install check is a guarantee ([#5339](https://github.com/callstack/agent-device/pull/5339)): before the host launches helper instrumentation, the installed helper is the artifact whose bytes the host verified. On a warm install memo the check costs one `adb shell pm path` spawn. Callers that only talk to a live session also run it, so a warm press pays three or four spawns. Skipping the check is unsafe while helper facts are process-global, keyed by serial, read once and trusted later:

- the install memo and the session registry use the serial, not the adb route ([#5665](https://github.com/callstack/agent-device/issues/5665));
- facts outlive what they describe, or can be copied to a later launch;
- liveness is inferred from host child-process fields;
- a send does not record whether its command left the host.

The session already has a strong mechanism. Each command opens a new connection and runs a mutual HMAC handshake on a per-launch secret shared only with the launched process, before any command byte is written. Android kills the helper process when its APK is replaced or removed. So over a trusted provider and adb channel, an authenticated command reaches the process this launch started, or nobody.

## Decision

**Typed send outcome.** `notSent` means no command byte was written: a connect error, a close or timeout before a proven hello, an unverified peer, or a failure after the hello but before the write. It carries `dispatched: no`. `sentUnknown` covers any failure after a command byte was written, including a reply lost because the helper died or another route took it. `answered` is a complete response, which may report the helper's own failure. Each action maps the outcome:

- after `notSent`, it retires the session and falls back;
- after `sentUnknown`, a mutation reports `dispatched: unknown` and is never replayed, and a read may fall back;
- after `answered` with `injected=false`, input keeps its host fallback.

Cancellation rejects. A cancellation before the write is `notSent`. A mutation cancelled after the write reports `dispatched: unknown`, as `sentUnknown` does, and is never replayed.

**Launch owns verification.** A command creates one install check for its artifact, route and policy. Session start and the one-shot runners require it, and they run it before they register a session or catch a start failure. Install failures and the `current-only` refusal stay typed. They never become a start backoff or a runtime reset. A successful install is recorded for the command, so the next launch in that command does not inspect again. A failed start invalidates the result, so a fallback or a retry checks again before it starts instrumentation. The `helperInstallPolicy` option and its `never` and `always` values are removed. `current-only` stays, internal to transient and non-owner reads. Settings locale keeps its own digest check of the APK bytes it runs.

**Route identity.** `AndroidAdbProvider` carries an optional opaque `route`.
- **Lease owners:** a lease owner creates the route once per lease or provider session. Object spread keeps it through every provider wrapper.
- **Host route:** there is one route per serial on the daemon's adb server.
- **Unknown routes:** a provider without `route`, such as a request-scoped resolver, keeps today's serial keying.
- **Registry:** one enumerable registry maps each route to its `RouteState`, which holds the state listed in the first rule.

**Claimed host serials.** A managed route that publishes its device on the host adb server claims that serial. A Limrun tunnel is one example. The host route for a claimed serial starts no helper; it resolves to the claiming route.

**Teardown transport.** A lease table stops answering for a lease before the driver stops it. So a route keeps its own teardown transport, bound when it launches. The lease owner closes the route through it, which drains holds and stops the session. Daemon cleanup by device closes the host route for that serial and the closing session's own route. It does not close every route that shares the serial.

**Session record.** The session is a discriminated union of `starting`, `ready` with a generation, `dead` with a reason, and `stopping`.
- **Death is observed:** the launch's exit or close listener, or a `notSent` or `sentUnknown` outcome, marks the session dead. Exit-status fields are not read for decisions.
- **Serialized transitions:** start, retire and stop run in order per route.
- **Generation-bound calls:** acquire returns the session object, and every send, retire and stop takes it. A call on a generation that is no longer current does nothing. A send on one is `notSent`.
- **Exact identity:** a command uses a ready session only when the session's package, runner, versionCode and sha256 equal the selected artifact's.

**Skip rule.** A ready session on a known route was launched right after a check, so it may serve automation commands and captures without another check.

## Alternatives considered

- **Check the install on every helper command.** This was the status quo. It costs a spawn per command for no added guarantee over an authenticated session.
- **Skip while the host child process looks alive.** Rejected: liveness inferred from process fields fails on event-only providers and on delayed exits.
- **An `admitted` flag on the session or on capture options.** Rejected: a flag can be copied to a later, unchecked launch.
- **Key routes by provider object.** Rejected: every wrapper spreads the provider into a fresh object, and a `WeakMap` cannot be enumerated for cleanup.
- **A transferable verification token and a full lifecycle rewrite.** Rejected: one check per command inside the launch functions gives the same invariant with less churn.
- **Let the helper report its own identity.** Rejected: a replaced APK can report anything.
- **Read the install once per request.** Rejected: it keeps one spawn per request for no added guarantee.

## Consequences and open gaps

- A warm press needs no `pm path` spawn on a known route. A launch still pays one.
- Limrun has no spawn, so it has no session. Every helper command there is a one-shot launch with its check.
- Two routes to one physical device fight over instrumentation. Each launch force-stops the other's helper. The losing route's next connection sees `notSent`; a command it already wrote sees `sentUnknown`, and a mutation is not replayed. Claimed serials prevent this for known routes. An unknown route that aliases a known route's device is not prevented.
- Trusted boundaries: the guarantee trusts the provider and the adb channel, because frames after the handshake are not authenticated. A holder of the helper signing key (CI-only since [#5341](https://github.com/callstack/agent-device/pull/5341)) can replace the helper without killing it, through a split install with `--dont-kill`. A same-path reinstall before Android 8 stays undetected by the warm path check.
