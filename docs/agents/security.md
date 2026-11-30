# Security boundaries

The CLI client owns local destinations; it trusts a remote daemon only for data and validated IDs.
Scripts and remote record stops reject daemon-chosen paths (#4518).
Remote trace/perf uses caller paths. Unnamed captures get unique client cwd names.
For remote trace/native perf, key start paths by endpoint, tenant, run, lease, session, and kind.
Before each start, mark the new capture pending and keep the last confirmed destination.
If the daemon rejects a repeated start and names the same capture ID, restore the confirmed destination.
If a start has no clear outcome, do not use the confirmed destination for a pathless stop.
For a pathless stop, require the daemon to match the client capture ID before it stops the capture.
Before a remote download, require the stop response to confirm that ID and read the destination from client state.
If the daemon does not confirm the ID, use a unique client cwd name.
After a successful full close or stop, retire the confirmed destination.
The daemon admits its state directory. Nobody trusts the network or other local users.
Out of scope: same uid, hostile root, ACLs, mounts, untrusted filesystems.
ADR 0041 owns credential transport.

ADR 0016 owns script destination writes and delivery limits.

## Proposed in #4669

#4669's credential/state private-write proposal needs approval.
Do not apply ADR 0016's path walk to screenshot `--out`, contact sheets, JUnit, traces, or recordings.
