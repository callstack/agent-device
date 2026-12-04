import { expect, test, vi } from 'vitest';
import { platformRuntimeHostFixture } from './runtime.fixtures.ts';
import { createAppleSnapshotRoute } from './snapshot-route.ts';
import {
  bridgeAcquisition,
  bridgePresentingHost,
  input,
  ios,
  presentSurface,
  runnerResult,
  signal,
  sourceReturning,
  surfaceRunnerResult,
  target,
  targetsResolvedBy,
} from './snapshot-route.fixtures.ts';

// The local bridge's circuit does not depend on the runner session the surface probe names, so its
// target identity read overlaps the probe's runner round trips instead of waiting behind them.
test('a local bridge capture resolves its target while the surface probe is in flight', async () => {
  const resolveTarget = vi.fn(async () => target);
  let resolvedBeforeProbeAnswered = false;
  const route = createAppleSnapshotRoute(bridgePresentingHost(), {
    source: sourceReturning(bridgeAcquisition()),
    targets: targetsResolvedBy(resolveTarget),
    systemSurfaceForeground: async () => {
      resolvedBeforeProbeAnswered = resolveTarget.mock.calls.length === 1;
      return { foreground: 'background' };
    },
  });

  await expect(
    route.capture(ios, input, signal(), async () => runnerResult()),
  ).resolves.toMatchObject({ producer: 'simulator-ax-bridge' });
  expect(resolvedBeforeProbeAnswered).toBe(true);
});

test('a surface capture ignores the target resolution the probe made unnecessary', async () => {
  const fallback = vi.fn(async () => surfaceRunnerResult());
  const resolveTarget = vi.fn(async () => {
    throw new Error('no app process');
  });
  const route = createAppleSnapshotRoute(platformRuntimeHostFixture(), {
    source: sourceReturning(bridgeAcquisition()),
    targets: targetsResolvedBy(resolveTarget),
    systemSurfaceForeground: async () => ({
      foreground: { kind: 'foreground', host: presentSurface.host } as const,
    }),
  });

  await expect(route.capture(ios, input, signal(), fallback)).resolves.toBeDefined();
  expect(resolveTarget).toHaveBeenCalledOnce();
  expect(fallback).toHaveBeenCalledOnce();
});
