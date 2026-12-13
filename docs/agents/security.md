# Security boundaries

The CLI client trusts its caller to choose local destinations.
The client trusts a remote daemon for data and validated identifiers.
Scripts and remote record stop reject daemon paths (#4518). Trace and perf take them.
The daemon admits its state directory. Nobody trusts the network or other local users.
Out of scope: same uid, hostile root, ACLs, mounts, untrusted filesystems.
ADR 0041 owns credential transport.

## Applied today

ADR 0016 judges caller-named script destinations on POSIX against the writing process's uid.
Both script publishers commit in the judged directory.
Remote script delivery caps in-memory bytes and error answers.

## Android app simulator

An APK on `apksim` executes on the daemon host.
Use a local daemon with trusted APKs only.

| Case | Rule |
| --- | --- |
| A public-network request selects an Android app simulator or uses its session | Except for `close`, reject the request before runtime binding, including each batch step. |
| A local request names an APK | Resolve the path from the request working directory. |
| A command uses `control.sock` | Validate the instance name. Send one line. Check the response status and byte count. |
| A stopped daemon owns an instance | Before you send `quit`, match the daemon PID, start time, and socket identity. |
| An APK supplies native libraries | Validate all ZIP entries before selection. Stage only direct `lib/<host ABI>/*.so` files. Publish only into an empty install directory for that ABI. Reject links. |

## Proposed in #4669

#4669 proposes private writes for credentials, client state, and daemon state (#4649): create each under a verified state root, and never write through a link at the final name.
Do not apply these before #4669 is approved.
Do not apply the ADR 0016 walk to other outputs. Screenshot `--out`, contact sheets, JUnit, traces, recordings keep a plain write to the path the caller names.
