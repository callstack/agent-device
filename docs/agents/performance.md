# Control request cost

Before you change request cost, process launches, caching, or benchmarks, read this.
A fact is a value that a request needs.

## Per-request paths

- If a fact is constant for the process or known in the request, do not start a host process, read a file tree, or hash code to get it.
  Pass the known fact instead.
  Example: `readProcessLock` reads the lock owner without `ps` (#5193).
- If two reads are independent, start them together.
  Example: the snapshot router resolves a route-scoped target during the surface probe (#5197).
- Read a fact once per request.
  If an action between two reads can change it, such as dispatch or recovery, read it again.
  Do not merge reads across a mutation boundary.

## Cache

- Cache a fact for the process lifetime only if it changes only with the installed version.
  Example: the installed runner source fingerprint in `runner-cache-metadata.ts` (#5196).
- In a source checkout, validate a cached fact by file stat.
  Example: `host-kit/src/code-signature-cache.ts`.
- Give each cache an owner, a generation, and an invalidation rule.

## Proof

- For each removed round trip, add a count test at the consuming seam.
  Add a positive control where the work is required.
  Examples: `daemon-client-metadata.test.ts`, `interaction-touch-android-readiness-spawns.test.ts`.
- Before you compare timings, prove that both runs use the same code origin (installed package or source checkout) and the same path.
  For path reachability, follow [review](review.md#reviewing).
  For suite runs, follow [performance suite](../../scripts/perf/README.md).

## Safety checks

Remove a deliberate safety check only with maintainer agreement.
Example: before an iOS Simulator read, `snapshot-target.ts` checks the cached target's PID start time.
