import { afterEach, expect, test, vi } from 'vitest';
import { readCloudGrant } from '../cli/connection/cloud-grant.ts';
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
  const env = cloudEnv();
  const args = ['connect', 'cloud', '--platform', 'ios', '--json'];
  const result = await runCliCapture(args, { env });
  expect(result.code, result.stderr).toBeNull();
  expect(JSON.parse(result.stdout).data).toMatchObject({
    cheaperOffers: [offer],
    metro: { mechanism: 'public-tunnel', prepared: false },
  });
  expect(result.stderr).not.toContain('Skipped cheaper offers');
  const human = await runCliCapture(args.slice(0, -1), { env: cloudEnv() });
  expect(human.stdout).toContain('Skipped cheaper offers: adc ($0.000594/min).');
  expect(human.stdout).toContain('Metro route: public-tunnel.');
  expect(result.stderr + result.stdout).not.toContain('unsafe-package');

  const retry = await runCliCapture(args, { env });
  expect(retry.code, retry.stderr).toBeNull();
  const data = JSON.parse(retry.stdout).data;
  expect(data.cloudSessionId).toBe(hostedDevice.id);
  expect(data.metro).not.toHaveProperty('mechanism');
  expect(data).not.toHaveProperty('cheaperOffers');
  expect(retry.stderr).not.toContain('Skipped cheaper offers');
});

test('keeps the lease and safe offers when a rate or route echoes credentials', async () => {
  const safe = { vendor: 'limrun', requiredPackage: '@agent-device/limrun', usdPerMinute: 0 };
  stubCloudApi({
    ...hostedDevice,
    attach: { ...hostedDevice.attach, daemonAuthToken: '84372619' },
    cheaperOffers: [
      { vendor: 'adc', requiredPackage: '@agent-device/adc', usdPerMinute: 0.84372619 },
      safe,
    ],
    metroMechanism: 'public-tunnel',
  });
  const result = await runCliCapture(['connect', 'cloud', '--platform', 'ios', '--json'], {
    env: { ...cloudEnv(), AGENT_DEVICE_CLOUD_API_KEY: 'public-tunnel' },
  });
  expect(result.code, result.stderr).toBeNull();
  expect(JSON.parse(result.stdout).data.cheaperOffers).toEqual([safe]);
  expect(result.stdout + result.stderr).not.toMatch(/84372619|public-tunnel/);
});

test('omits advice for a vendor pin or an already advertised plugin', () => {
  const offer = { vendor: 'adc', requiredPackage: '@agent-device/adc', usdPerMinute: 0 };
  const hints = { cheaperOffers: [offer], metroMechanism: 'provider-tunnel' };
  const expected = { metroMechanism: 'provider-tunnel' };
  expect(readCloudGrant(hints, { vendor: 'expo', accepts: [] }, [])).toEqual(expected);
  const plugin = { kind: 'plugin' as const, plugin: offer.requiredPackage };
  expect(readCloudGrant(hints, { accepts: [plugin] }, [])).toEqual(expected);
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
