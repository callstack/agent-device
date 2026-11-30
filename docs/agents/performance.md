# Control request cost

## Per-request paths

- If a fact is constant for the process or known in the request, pass it.
  Do not start a host process, read a file tree, or hash code to get it.
- Start independent reads together.
- Read a fact once per request.
  If an action between two reads, such as dispatch or recovery, can change it, read it again.

## Cache

- Cache a fact for the process lifetime only if it changes only with the installed version.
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
Snapshot helper admission hashes the installed APK on each cached use.
Version, path, size, and timestamps cannot prove unchanged bytes.
Locale hashes again before `app_process` to detect replacement after admission.
