# ADR 0043: Route-owned Android helper sessions

## Status

Accepted. Implementation is pending.

Process history is deleted once complete; git history keeps it.

Decision history: on 2026-12-18, after [#5705](https://github.com/callstack/agent-device/issues/5705), routes without an identity changed from serial keying to operation-local state, and a claimed host serial changed from a redirect to an exclusion. Both exceptions let one owner reach another owner's helper. On the same day the host route changed from the local claim's lifetime to replacement when its local owner closes, because the platform sees no claim identity ([#5673](https://github.com/callstack/agent-device/pull/5673)).

This ADR amends [ADR 0002](0002-persistent-platform-helper-sessions.md) for Android. It changes when a failed session command may fall back, and it adds the ownership, install-check and teardown rules below.

## Rules at a glance

- An adb route owns its helper state. Nothing is keyed by serial alone. A route-less provider keeps operation-local state.
- A managed tunnel serial is excluded from host use until it disconnects.
- Every launch requires the verified helper bytes on its route. One lazy check per routed command serves all its launches. A ready session on the exact known route needs none.
- After `notSent`, every action may fall back. After a command byte was written, a mutation is never replayed.
- Teardown closes only the owner it holds, through that route's own transport.

## Context

The helper install check is a guarantee ([#5339](https://github.com/callstack/agent-device/pull/5339)): before the host launches helper instrumentation, the installed helper is the artifact whose bytes the host verified. A warm check costs one `adb shell pm path` spawn, and callers that only talk to a live session pay it too. Skipping it is unsafe while helper facts are keyed by serial ([#5665](https://github.com/callstack/agent-device/issues/5665)): a serial lookup can select another route's live session, which passes the handshake with its own launch secret, and no check on the intended device corrects that. [#5705](https://github.com/callstack/agent-device/issues/5705) measured the cost and reproduced the cross-route effects.

Each session command opens a new connection and runs a mutual HMAC handshake on a per-launch secret shared only with the launched process, before any command byte is written. Android kills the helper process when its APK is replaced or removed. So over a trusted provider and adb channel, an authenticated command on the right route reaches the process this launch started, or nobody.

## Decision

**Route identity.** The transport and its route identity resolve together, once per command. An explicit helper transport wins over the ambient provider scope.
- **Lease owners:** each lease or provider session creates a private route. Every provider wrapper keeps it.
- **Host routes:** a host route is identified by the daemon's adb server and the target serial. It is replaced when its local owner closes, so the next owner takes a new route. A close that cannot prove the helper release keeps the route, and the next host command recovers that release first.
- **Unmarked routes:** a provider without a route and a bare executor are operation-local. Their state never outlives the operation, and no other operation borrows it or sees it published. There is no serial or default key for them.
- **Registry:** one enumerable registry maps each known route to its `RouteState`: the verified install, the session, the backoff, the holds (operations that keep a session for their whole run), the exit-status probe and the pending retirement (a release a teardown could not prove).

**Aliases.** A managed route that publishes its device on the host adb server, such as a Limrun tunnel, excludes that serial from host discovery and direct host use until disconnect, including while the tunnel connects or closes. A host request for an excluded serial is refused with a typed reason. It is not redirected to the managed route, because a host caller has no lease authority.

**Per-launch byte check.** Before every session or one-shot launch, the host requires the selected artifact's verified bytes on that route. Only an unchanged base path that was verified for that route and artifact admits a warm launch. Otherwise the host inspects the installed digest and installs verified bytes, or refuses. Install failures and the `current-only` refusal stay typed. They never become a start backoff or a runtime reset. Settings locale keeps its own digest check of the APK bytes it runs. Every session send authenticates with the launch secret and checks current authority immediately before it writes command bytes.

**Check frequency.** A routed command creates one lazy check per route, artifact and policy. Session start and the one-shot runners await it before they register a session or catch a start failure. A successful result is shared inside the command while it stays valid. A failed start, a failed hello, a suspected replacement or a loss of authority invalidates it, so a retry or fallback checks again. Only a ready session on the exact known route pays zero checks. It is not an unconditional check per request.

**Typed send outcome.** `notSent` means no command byte was written: a connect error, a close or timeout before a proven hello, an unverified peer, or a failure after the hello but before the write. It carries `dispatched: no`. `sentUnknown` covers any failure after a command byte was written. `answered` is a complete response, which may report the helper's own failure.
- After `notSent`, the action retires the session and falls back.
- After `sentUnknown`, a mutation reports `dispatched: unknown` and is never replayed, and a read may fall back.
- After `answered` with `injected=false`, input keeps its host fallback.

Cancellation rejects. A cancellation before the write is `notSent`. A mutation cancelled after the write reports `dispatched: unknown` and is never replayed.

**Session record.** The session is a discriminated union of `starting`, `ready` with a generation, `dead` with a reason, and `stopping`. Start, retire and stop run in order per route. Acquire returns the session object, and every send, retire and stop takes it. A call on a generation that is no longer current does nothing, and a send on one is `notSent`. The exit or close listener, or a `notSent` or `sentUnknown` outcome, marks the session dead. A command uses a ready session only when its package, runner, versionCode and sha256 equal the selected artifact's.

**Teardown.** Cleanup closes only the owner it holds. It revokes admission, drains starts, sends, one-shots and holds, then retires the helper through the route's private transport, bound at launch, before the lease is released or the tunnel disconnects. A lease shared by other sessions stays active for them. On transport loss, the host reaps its local resources and reports an uncertain release. A replacement is never resolved by serial. Fallback, publication and package-wide cleanup require current authority over the route. Shutdown stops only the launches it owns.

## Alternatives considered

- **Check the install on every helper command.** This was the status quo. It costs a spawn per helper preparation for no added guarantee over an authenticated session on the right route.
- **Keep serial keying for host and unknown routes.** Rejected: a same-serial route then reaches another route's session, memo and pending release.
- **Redirect a claimed host serial to the managed route.** Rejected: it hands lease authority to a caller that has none.
- **Skip while the host child process looks alive.** Rejected: process fields fail on event-only providers and delayed exits.
- **An `admitted` flag on the session or on capture options.** Rejected: a flag can be copied to a later, unchecked launch.
- **Owner-held launch handles carried by the request.** Rejected: no existing lifetime owns local, borrowed and leased work. Leases are shared by sessions, sessionless reads have no session, and shutdown has no request.
- **Private owner slots instead of route keys.** Not chosen: they need the same alias exclusion, fences and drain, and replace every store. They are the fallback if route keys leak across owners.
- **Let the helper report its own identity.** Rejected: a replaced APK can report anything.

## Consequences and open gaps

- A warm command on a known route needs no `pm path` spawn. A launch still pays one check per command.
- Limrun has no spawn, so it has no session. Every helper command there is a one-shot launch with its check.
- An undisclosed physical alias, such as one device reached through two unrelated adb servers, is not detected. Each launch force-stops the other's helper. The losing route sees `notSent` or `sentUnknown`, and a mutation is not replayed.
- Trusted boundaries: the guarantee trusts the provider and the adb channel, because frames after the handshake are not authenticated. A holder of the helper signing key (CI-only since [#5341](https://github.com/callstack/agent-device/pull/5341)) can replace the helper without killing it, through a split install with `--dont-kill`. A same-path reinstall before Android 8 stays undetected by the warm path check.
