# Security boundaries

The client owns local paths; the daemon supplies only data and validated IDs.
Reject daemon-chosen paths in scripts and remote record stops (#4518).
Trace/perf uses caller paths. Unnamed captures get unique cwd names.
Key trace/perf paths by endpoint, tenant, run, lease, session, and kind.
On start, mark identity pending.
If the daemon rejects a start with the same capture ID, restore the saved path.
On pathless stop, send the client capture ID.
If the daemon confirms the live capture ID on stop, use the saved path.
If a start reports a different live capture ID, refuse a pathless stop before dispatch.
If a stop reports an ID mismatch, retire the saved path and use a unique cwd name for a later retry.
If the outcome is unclear, use a unique cwd name.
After close or stop, retire the path.
The daemon admits its state directory. Nobody trusts the network or other local users.
Out of scope: same uid, hostile root, ACLs, mounts, untrusted filesystems.
ADR 0041 owns credential transport.

ADR 0016 owns script destination writes and delivery limits.

## Proposed in #4669

Until #4669 is approved, do not apply its credential and state private-write proposal.
The proposal creates credential, client state, and daemon state files under a verified state root.
It never writes through a link at the final name.
Do not apply ADR 0016's path walk to screenshot `--out`, contact sheets, JUnit, traces, or recordings.
