# Security boundaries

The caller chooses local destinations.
Scripts and remote record stop reject daemon paths (#4518).
Pathless trace and perf stops require a matching capture ID to reuse start paths.
When the capture is foreign, specify a stop path.
The daemon admits its state directory; network and other users are untrusted.
Out of scope: same uid, hostile root, ACLs, mounts, untrusted filesystems.
ADR 0041 owns credential transport.

## Applied today

ADR 0016 judges caller-named script destinations on POSIX against the writing process's uid.
Both script publishers commit in the judged directory.
Remote script delivery caps in-memory bytes and error answers.

## Proposed in #4669

#4669 proposes private writes for credentials, client state, and daemon state (#4649) under a verified state root, without final-name links.
Do not apply these before #4669 is approved.
Do not apply the ADR 0016 walk to other outputs. Screenshot `--out`, contact sheets, JUnit, traces, and recordings use plain writes to caller paths.
