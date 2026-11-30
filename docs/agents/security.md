# Security boundaries

The CLI client trusts its caller to choose local destinations.
The client trusts a remote daemon for data and validated identifiers.
Remote downloads use caller paths. Unnamed trace/perf files get unique client cwd names.
For remote trace or native perf, scope start paths by endpoint, tenant, run, lease, session, and kind. Before a new start, invalidate the old path. For a pathless stop, use only that record. After a successful stop, retire it before download.
The daemon admits its state directory. Nobody trusts the network or other local users.
Out of scope: same uid, hostile root, ACLs, mounts, untrusted filesystems.
ADR 0041 owns credential transport.

## Applied today

ADR 0016 judges caller-named script destinations by the writer's POSIX uid; both publishers commit there.
Remote script delivery caps memory and error answers.

## Proposed in #4669

Do not apply #4669's private-write proposal for credentials and state before approval.
Do not apply ADR 0016's path walk to screenshot `--out`, contact sheets, JUnit, traces, or recordings.
