# Security boundaries

Reject daemon-chosen paths in scripts and remote record stops (#4518).
Use caller paths for trace/perf. Give unnamed captures unique cwd names.
Key paths by endpoint, tenant, run, lease, session, and kind.
On start, mark ID pending.
If start rejects the same ID, keep the saved path.
If settled state names a foreign ID, refuse pathless stop.
On pathless stop, send the client ID.
If stop confirms the ID, use the saved path.
If stop rejects the ID, retire the saved path and retry with a unique cwd name.
If an explicit stop succeeds, clear unchanged foreign state.
If the outcome is unclear, use a unique cwd name.
After close or stop, retire the saved path.
The daemon admits state; trust neither network nor other local users.
Out of scope: same uid, hostile root, ACLs, mounts, untrusted filesystems.
ADR 0041 owns credential transport.

ADR 0016 owns script destination writes and delivery limits.

## Proposed in #4669

Until #4669 is approved, do not apply its private-write proposal.
It creates credentials and client/daemon state under a verified root without following a final-name link.
Do not apply ADR 0016's path walk to screenshot `--out`, contact sheets, JUnit, traces, or recordings.
