import { afterEach, expect, test, vi } from 'vitest';
import { runCliCapture } from './cli-capture.ts';
import { cloudEnv, hostedDevice, stubCloudApi } from './cli-cloud-session.fixtures.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('reports cheaper offers and granted Metro support without claiming preparation', async () => {
  const offer = { vendor: 'adc', requiredPackage: '@agent-device/adc', usdPerMinute: 0.000594 };
  stubCloudApi({
    ...hostedDevice,
    cheaperOffers: [offer, { ...offer, requiredPackage: 'unsafe-package' }],
    metroMechanism: 'public-tunnel',
  });
  const result = await runCliCapture(['connect', 'cloud', '--platform', 'ios', '--json'], {
    env: cloudEnv(),
  });
  expect(result.code, result.stderr).toBeNull();
  expect(JSON.parse(result.stdout).data).toMatchObject({
    cheaperOffers: [offer],
    metro: { mechanism: 'public-tunnel', prepared: false },
  });
  expect(result.stderr).toContain('adc ($0.000594/min)');
  expect(result.stderr).toContain('agent-device plugins add @agent-device/router');
  expect(result.stderr + result.stdout).not.toContain('unsafe-package');
});

test('ignores malformed advice and unknown mechanisms without failing the lease', async () => {
  stubCloudApi({
    ...hostedDevice,
    cheaperOffers: [
      { vendor: 'adc', requiredPackage: '@agent-device/limrun', usdPerMinute: 0 },
      { vendor: 'adc', requiredPackage: '@agent-device/adc', usdPerMinute: -1 },
      null,
    ],
    metroMechanism: 'unknown',
  });
  const result = await runCliCapture(['connect', 'cloud', '--platform', 'ios', '--json'], {
    env: cloudEnv(),
  });
  expect(result.code, result.stderr).toBeNull();
  const data = JSON.parse(result.stdout).data;
  expect(data.metro).toEqual({ prepared: false });
  expect(data).not.toHaveProperty('cheaperOffers');
  expect(result.stderr).not.toContain('Skipped cheaper offers');
});
