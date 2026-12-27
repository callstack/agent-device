import assert from 'node:assert/strict';
import { test } from 'vitest';
import { completeDevicectlSections } from '../devicectl-device.ts';

test('a key the deprecated sections carry is never replaced from `properties`', () => {
  const deprecated = {
    connectionProperties: { tunnelState: 'old', transportType: null, tunnelIPAddress: 'old' },
    hardwareProperties: { platform: 'old', udid: 'old', marketingName: 'old', reality: 'old' },
    deviceProperties: {
      name: 'old',
      productType: 'old',
      deviceType: 'old',
      osVersionNumber: 'old',
      bootState: 'old',
      developerModeStatus: 'old',
    },
  };
  const properties = {
    connection: { state: 'new', transportType: 'new', tunnelIPAddressString: 'new' },
    hardware: {
      platform: 'new',
      udid: 'new',
      marketingName: 'new',
      reality: 'new',
      productType: 'new',
      deviceType: 'new',
    },
    software: { osVersionNumber: { stringValue: 'new' } },
    state: { name: 'new', bootState: 'new', developerModeStatus: { new: {} } },
  };
  assert.deepEqual(completeDevicectlSections({ ...deprecated, properties }), {
    ...deprecated,
    properties,
  });
  const facts = Object.values(completeDevicectlSections({ properties })).flatMap((section) =>
    section === properties ? [] : Object.values(section ?? {}),
  );
  assert.deepEqual(new Set(facts), new Set(['new']));
});

test('`properties` answers only with a string or a single enum case', () => {
  const developerMode = (developerModeStatus: unknown) =>
    completeDevicectlSections<{ deviceProperties?: Record<string, unknown> }>({
      properties: { state: { developerModeStatus, name: 3 } },
    }).deviceProperties;
  assert.equal(developerMode({ disabled: {} })?.developerModeStatus, 'disabled');
  assert.equal(developerMode({ disabled: {} })?.name, undefined);
  for (const malformed of ['enabled', { enabled: [] }, { enabled: null }, { a: {}, b: {} }, {}]) {
    assert.equal(developerMode(malformed)?.developerModeStatus, undefined);
  }
});
