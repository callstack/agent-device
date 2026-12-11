import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  DEVICE_ROUTER_VENDOR_PACKAGES,
  deviceRouterVendorVersions,
} from '@agent-device/contracts/plugin-installation';
import { ROUTER_VENDOR_PLUGINS } from './vendors.ts';

const manifest = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'),
) as { dependencies: Record<string, string> };

test('the package depends on exactly the vendor plugins and versions the plugin store expects', () => {
  // Packing turns each workspace range into the router's release; a vetted external vendor keeps
  // its pinned release. The store checks the packed dependencies against the same versions.
  expect(manifest.dependencies).toEqual(deviceRouterVendorVersions('workspace:*'));
  expect(Object.keys(ROUTER_VENDOR_PLUGINS).sort()).toEqual([...DEVICE_ROUTER_VENDOR_PACKAGES]);
});

test('each vendor plugin contributes a provider that a cloud booking can attach to', () => {
  for (const [name, factory] of Object.entries(ROUTER_VENDOR_PLUGINS)) {
    const plugin = factory() as { contributes: { kind: string; hostedAttachment?: unknown }[] };
    const providers = plugin.contributes.filter((claim) => claim.kind === 'provider');
    expect(providers, name).toHaveLength(1);
    expect(providers[0]?.hostedAttachment, name).toBeDefined();
  }
});
