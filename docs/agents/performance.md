# Control request cost

A fact is a value that a request needs.

## Per-request paths

- If a fact is constant for the process or known in the request, pass it.
  Do not start a host process, read a file tree, or hash code to get it.
  Example: `readProcessLock` reads the lock owner without `ps` (#5193).
- Start independent reads together.
  Example: the snapshot router resolves a route-scoped target during the surface probe (#5197).
- Read a fact once per request.
  If an action between two reads, such as dispatch or recovery, can change it, read it again.

## Cache

- Cache a fact for the process lifetime only if it changes only with the installed version.
  Example: the runner source fingerprint in `runner-cache-metadata.ts` (#5196).
- Only if a missed same-size rewrite within one filesystem timestamp tick is acceptable, validate a source-checkout fact by file stat.
  Example: `packages/host-kit/src/code-signature-cache.ts`.
- Give each cache an owner, a generation, and an invalidation rule.

## Proof

- For each removed round trip, add a count test at the consuming seam.
  Add a positive control where the work is required.
  Example: `daemon-client-metadata.test.ts`.
- Before you compare timings, prove that both runs use the same code origin (installed package or source checkout) and the same path.
  For suite runs, follow [performance suite](../../scripts/perf/README.md).

## Safety checks

Remove a deliberate safety check only with maintainer agreement.
Example: `snapshot-target.ts` checks a cached target's PID start time.
Snapshot helper admission pulls and hashes the installed base APK on each cached use.
Package version, path, size, and timestamps do not prove the bytes after a same-version replacement.
Locale execution hashes again before `app_process` because the APK can change after admission.
