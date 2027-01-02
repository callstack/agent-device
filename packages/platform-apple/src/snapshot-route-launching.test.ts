import { expect, test, vi } from 'vitest';
import { platformRuntimeHostFixture } from './runtime.fixtures.ts';
import { createAppleSnapshotRoute } from './snapshot-route.ts';
import {
  input,
  ios,
  runnerResult,
  signal,
  sourceReturning,
  target,
  targetsResolvedBy,
} from './snapshot-route.fixtures.ts';

test.for([
  [-1, 1, 'used XCTest for this app generation.'],
  [4_999, 2, 'used XCTest for this capture while the app was still launching.'],
  [5_000, 1, 'used XCTest for this app generation.'],
] as const)(
  'a missing accessibility server %i ms after the process start leaves %i bridge reads for two captures',
  async ([ageMs, reads, warning]) => {
    const code = 'application-server-unavailable';
    const source = sourceReturning({
      stage: 'failed',
      failure: { kind: 'transport-failure', code },
    });
    const now = Date.UTC(2027, 0, 1, 12) + ageMs;
    const route = createAppleSnapshotRoute(
      { ...platformRuntimeHostFixture(), clock: { now: () => now, sleep: async () => {} } },
      {
        source,
        targets: targetsResolvedBy(
          vi.fn(async () => ({ ...target, processStartTime: 'Fri Jan  1 12:00:00 2027' })),
        ),
      },
    );

    const first = await route.capture(ios, input, signal(), async () => runnerResult());
    await route.capture(ios, input, signal(), async () => runnerResult());

    expect(source.acquire).toHaveBeenCalledTimes(reads);
    expect(first.warnings).toEqual([`Simulator AX snapshot unavailable (${code}); ${warning}`]);
  },
);
