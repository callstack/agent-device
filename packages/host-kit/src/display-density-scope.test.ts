import { expect, test } from 'vitest';
import { openDisplayDensityScope, recordDisplayDensity } from './display-density-scope.ts';

const DEVICE = 'emulator-density';

test('a scope sees only the densities its own captures measured, even when scopes overlap', async () => {
  const first = openDisplayDensityScope();
  const second = openDisplayDensityScope();
  let releaseFirst = () => {};
  const firstWaits = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  recordDisplayDensity(DEVICE, 4);

  const running = first.run(async () => {
    recordDisplayDensity(DEVICE, 2);
    await firstWaits;
  });
  await second.run(async () => recordDisplayDensity(DEVICE, 3));
  releaseFirst();
  await running;

  expect(first.measured(DEVICE)).toBe(2);
  expect(second.measured(DEVICE)).toBe(3);
  expect(openDisplayDensityScope().measured(DEVICE)).toBeUndefined();
});

test('a scope opened inside another keeps its captures from the outer scope', async () => {
  const outer = openDisplayDensityScope();
  const inner = openDisplayDensityScope();

  await outer.run(async () => {
    recordDisplayDensity(DEVICE, 2);
    await inner.run(async () => recordDisplayDensity(DEVICE, 3));
  });

  expect(outer.measured(DEVICE)).toBe(2);
  expect(inner.measured(DEVICE)).toBe(3);
});

test('a capture that reports no usable density records none', async () => {
  const scope = openDisplayDensityScope();

  await scope.run(async () => {
    recordDisplayDensity(DEVICE, 2);
    recordDisplayDensity(DEVICE, 0);
  });

  expect(scope.measured(DEVICE)).toBeUndefined();
});
