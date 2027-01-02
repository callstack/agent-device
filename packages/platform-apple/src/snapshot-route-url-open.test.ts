import type { SnapshotSourceOutcome } from '@agent-device/capture-kit/snapshot-source-channel';
import { expect, test, vi } from 'vitest';
import { platformRuntimeHostFixture } from './runtime.fixtures.ts';
import {
  bridgeAcquisition,
  input,
  ios,
  runnerResult,
  signal,
  target,
  targetsResolvedBy,
} from './snapshot-route.fixtures.ts';
import { createAppleSnapshotRoute } from './snapshot-route.ts';

test('a URL open that the bridge answers leaves later captures on the fallback', async () => {
  const outcomes: SnapshotSourceOutcome[] = [
    { stage: 'failed', failure: { kind: 'unsupported', code: 'remote-content-boundary' } },
    bridgeAcquisition(),
  ];
  let acquisitions = 0;
  const source = {
    acquire: vi.fn(async () => outcomes[Math.min(acquisitions++, outcomes.length - 1)]!),
    close: vi.fn(async () => {}),
  };
  const fallback = vi.fn(async () => runnerResult());
  const route = createAppleSnapshotRoute(platformRuntimeHostFixture(), {
    source,
    targets: targetsResolvedBy(vi.fn(async () => target)),
  });

  await route.capture(ios, input, signal(), fallback);
  await expect(
    route.awaitObservable(ios, input.options.appBundleId, signal(), {
      readDisabledBridgeOnce: true,
    }),
  ).resolves.toEqual({ observation: 'observable' });
  expect(source.acquire).toHaveBeenCalledTimes(2);

  const later = await route.capture(ios, input, signal(), fallback);
  expect(source.acquire).toHaveBeenCalledTimes(2);
  expect(fallback).toHaveBeenCalledTimes(2);
  expect(later.warnings).toEqual([
    'Simulator AX snapshot unavailable (circuit-disabled); used XCTest for this app generation.',
  ]);
});
