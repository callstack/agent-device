import { DEVICE_ROUTER_VENDOR_PACKAGES } from '@agent-device/contracts/plugin-installation';
import { getProviderPluginDeclaration } from '@agent-device/contracts/provider-plugin-catalog';
import { asCloudRecord, containsCloudCredential } from '../cloud-response.ts';
import type { CloudAccept } from './cloud-attachment-schema.ts';

type Offer = { vendor: string; requiredPackage: string; usdPerMinute: number };

export type CloudGrant = {
  cheaperOffers?: Offer[];
  metroMechanism?: 'adb-reverse' | 'provider-tunnel' | 'public-tunnel';
};

// Ignore unsafe hints individually without invalidating the lease.
export function readCloudGrant(
  record: Record<string, unknown>,
  request: { vendor?: string; accepts: readonly CloudAccept[] },
  credentials: readonly string[],
): CloudGrant {
  const grant: CloudGrant = {};
  const route = record.metroMechanism;
  if (
    (route === 'adb-reverse' || route === 'provider-tunnel' || route === 'public-tunnel') &&
    !containsCloudCredential(route, credentials)
  ) {
    grant.metroMechanism = route;
  }
  if (request.vendor || !Array.isArray(record.cheaperOffers)) return grant;
  const offers = new Map<string, Offer>();
  for (const entry of record.cheaperOffers) {
    const { vendor, requiredPackage, usdPerMinute } = asCloudRecord(entry) ?? {};
    if (
      typeof vendor !== 'string' ||
      typeof requiredPackage !== 'string' ||
      !DEVICE_ROUTER_VENDOR_PACKAGES.includes(requiredPackage) ||
      getProviderPluginDeclaration(vendor)?.package !== requiredPackage ||
      request.accepts.some((a) => typeof a !== 'string' && a.plugin === requiredPackage) ||
      typeof usdPerMinute !== 'number' ||
      !Number.isFinite(usdPerMinute) ||
      usdPerMinute < 0
    )
      continue;
    const offer = { vendor, requiredPackage, usdPerMinute };
    if (!containsCloudCredential(offer, credentials)) offers.set(vendor, offer);
  }
  if (offers.size) grant.cheaperOffers = [...offers.values()];
  return grant;
}
