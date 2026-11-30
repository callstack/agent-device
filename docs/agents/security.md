# Security boundaries

The client owns local paths; the daemon supplies only data and validated IDs.
Reject daemon-chosen paths in scripts and remote record stops (#4518).
Trace/perf uses caller paths. Unnamed captures get unique cwd names.
Key trace/perf paths by endpoint, tenant, run, lease, session, and kind.
On start, mark identity pending.
Restore the path only after a same-ID rejection.
On pathless stop, send the client capture ID.
Use a saved path only after ID confirmation.
On unclear outcomes or ID mismatch, use a unique cwd name.
After close or stop, retire the path.
The daemon admits its state directory. Nobody trusts the network or other local users.
Out of scope: same uid, hostile root, ACLs, mounts, untrusted filesystems.
ADR 0041 owns credential transport.

ADR 0016 owns script destination writes and delivery limits.

## Proposed in #4669

#4669's credential/state private-write proposal needs approval.
Do not apply ADR 0016's path walk to screenshot `--out`, contact sheets, JUnit, traces, or recordings.
