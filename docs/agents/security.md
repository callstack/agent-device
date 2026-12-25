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
| A request selects an Android app simulator or uses its session | Require the local Unix socket and no lease scope before discovery, locking and binding. Apply this rule to each batch step and to `close`. |
| `devices` lists Android app simulators | Include them only for a caller that can select one. Use the inventory host home. If the host names no home, skip the scan. List only entries with a valid instance name in an owner-controlled directory that is not a link. Send only `ping`, and count only a `pong` reply as booted. Do not run the Android CLI. Do not set `includeAppSimulators` in a request that selects a device. |
| A local request names an APK | Resolve the path once from the request working directory. Stage one private copy. Read its manifest and install that copy. Remove the copy when the binding closes. |
| A command uses `control.sock` | Validate the instance name. Refuse a name that differs in case from its directory. Send one line. Check the response status and byte count. |
| A request opens a URL | Send it only to an app that this daemon launched or already attached to. Name the app package in the intent. Without an installed package, APKSim can open the URL on the host. Do not put the URL in errors. |
| The app log stream holds `control.sock` | Make the ownership check that commands make. Connect through the hard link to the registered socket. Mute the `droidsim-ctl` and `droidsim-ime` tags, because they repeat typed text. Read without a pause, because unread data blocks all control commands. Limit the bytes that wait for the log file to 16 MiB. |
| The app crashes | Report `last_crash.txt` only if it is a regular file, the process user owns it, and this run wrote it. Name it in later commands only if that run opened. Give only its path. Do not copy its text into errors, notes or logs, because it repeats typed text. |
| Another process launched the app | Refuse launch, installation and clearing state. Refuse all else until a plain `open` attaches. |
| A plain `open` names the package of a foreign instance | Attach. An attach, an install and a launch, until registration, take one reservation in the APKSim storage first. Refuse if it is held. Pin a socket of the process user in a trusted directory with a hard link. Read the package through it. Refuse another package, a URL, and an app that a daemon launched, because cleanup can quit it. Record it only after the daemon publishes the session. Until then, keep the earlier record. |
| The daemon is attached to an app | Send commands only through the hard link in daemon memory. After a restart, refuse until a plain `open`. While the app is stopped, launch nothing. Never send `quit` or signal the process. A session's `close` of its app, daemon shutdown and cleanup remove only the link. Refuse any other `close` while an app runs. Keep it apart from links of launched apps: cleanup sends `quit` to those. |
| Startup fails before registration | Stop only the spawned process group. |
| A stopped daemon owns an instance | Check the absolute home path from the root. Reject links and replaceable ancestors before storage access. Verify that the home, APKSim storage and owner directories belong to the process user and reject links and group or world write access. Send `quit` only through the hard link to the registered socket in the directory for that daemon PID and start time. |
| An APK supplies native libraries | Validate all ZIP entries before selection. Stage only direct `lib/<host ABI>/*.so` files. Check the install directory and its parents. Reject links and other writable owners. Preserve existing libraries. Rename the staged directory into the empty ABI directory. On failure, remove only owned staging. Keep the installation and skip launch. |

## iOS simulator screenshots

| Condition | Required action |
| --- | --- |
| The local runtime reads a display | Require one integrated panel in the default simulator set. Refuse scoped tool and runner providers. Bind the reader to the selected developer directory and the exact device UUID. |
| A request uses the reader | Hold the simulator status-bar lock. Verify the boot and port inventory. Check the power of every screen. Copy only visible opaque pixels from a supported surface. Discard a frame if the surface, screen or orientation changes during the read. |
| The reader returns a frame | Check the sequence, byte limit and upright PNG dimensions. Keep paths in the host. Write only to the reserved destination. |
| A read fails before the write | If the caller is still active, use the standard capture path. On cancellation or a write error, stop. |

## Proposed in #4669

#4669 proposes private writes for credentials, client state, and daemon state (#4649): create each under a verified state root, and never write through a link at the final name.
Do not apply these before #4669 is approved.
Do not apply the ADR 0016 walk to other outputs. Screenshot `--out`, contact sheets, JUnit, traces, recordings keep a plain write to the path the caller names.
