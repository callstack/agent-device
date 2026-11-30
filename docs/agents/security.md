# Security boundaries

The CLI client trusts its caller to choose local destinations.
The client trusts a remote daemon for data and validated identifiers.
Scripts and remote record stop reject daemon paths (#4518). Trace and perf take them.
The daemon admits its state directory. Nobody trusts the network or other local users.
Out of scope: same uid, hostile root, ACLs, mounts, untrusted filesystems.
ADR 0041 owns credential transport.

## Revyl artifact storage

The operator selects each admitted Revyl artifact origin through `REVYL_ARTIFACT_ORIGINS` or the
plugin's `artifactOrigins` option. Do not derive this policy from a Revyl response.
The network stack resolves the configured host when the upload starts. The host can resolve
differently after admission, so the operator must trust the configured origin's DNS and TLS identity.
The first build byte is written by the presigned PUT after the returned URL's origin matches the
configured set. The worker receives the download URL only after the same check.

| Case | Result |
| --- | --- |
| Returned HTTPS URL has an exact configured origin | Accept |
| Returned loopback HTTP URL exactly matches the configured origin and `REVYL_API_URL` | Accept for a local backend |
| No artifact origin is configured | Refuse before the PUT |
| Returned URL has another scheme, origin, credentials, or literal IP host | Refuse before the PUT |
| Configured value has a path, query, fragment, credentials, cleartext non-loopback scheme, or literal IP host | Refuse when the client is built |
| Upload response redirects | Refuse the redirect |

## Applied today

ADR 0016 judges caller-named script destinations on POSIX against the writing process's uid.
Both script publishers commit in the judged directory.
Remote script delivery caps in-memory bytes and error answers.

## Proposed in #4669

#4669 proposes private writes for credentials, client state, and daemon state (#4649): create each under a verified state root, and never write through a link at the final name.
Do not apply these before #4669 is approved.
Do not apply the ADR 0016 walk to other outputs. Screenshot `--out`, contact sheets, JUnit, traces, recordings keep a plain write to the path the caller names.
