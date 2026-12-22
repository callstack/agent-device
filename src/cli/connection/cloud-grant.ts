import {
  DEVICE_ROUTER_PLUGIN_PACKAGE,
  DEVICE_ROUTER_VENDOR_PACKAGES,
  pluginInstallCommand,
} from '@agent-device/contracts/plugin-installation';
import { getProviderPluginDeclaration } from '@agent-device/contracts/provider-plugin-catalog';
import { readVersion } from '@agent-device/host-kit/version';

type Offer = { vendor: string; requiredPackage: string; usdPerMinute: number };

export type CloudGrant = {
  cheaperOffers?: Offer[];
  metroMechanism?: 'adb-reverse' | 'provider-tunnel' | 'public-tunnel';
};

// Optional broker hints must never invalidate a usable lease or supply command text.
export function readCloudGrant(record: Record<string, unknown>): CloudGrant {
  const grant: CloudGrant = {};
  const mechanism = record.metroMechanism;
  if (
    mechanism === 'adb-reverse' ||
    mechanism === 'provider-tunnel' ||
    mechanism === 'public-tunnel'
  ) {
    grant.metroMechanism = mechanism;
  }
  if (!Array.isArray(record.cheaperOffers)) return grant;
  const offers = new Map<string, Offer>();
  for (const entry of record.cheaperOffers) {
    if (!entry || typeof entry !== 'object') continue;
    const { vendor, requiredPackage, usdPerMinute } = entry;
    if (
      typeof vendor === 'string' &&
      DEVICE_ROUTER_VENDOR_PACKAGES.includes(requiredPackage) &&
      getProviderPluginDeclaration(vendor)?.package === requiredPackage &&
      typeof usdPerMinute === 'number' &&
      Number.isFinite(usdPerMinute) &&
      usdPerMinute >= 0
    ) {
      offers.set(vendor, { vendor, requiredPackage, usdPerMinute });
    }
  }
  if (offers.size) grant.cheaperOffers = [...offers.values()];
  return grant;
}

export function cheaperOfferNotice(offers: Offer[]): string {
  const rates = offers.map(({ vendor, usdPerMinute }) => `${vendor} ($${usdPerMinute}/min)`);
  const command = pluginInstallCommand({ package: DEVICE_ROUTER_PLUGIN_PACKAGE }, readVersion());
  return `Skipped cheaper offers because plugins were missing: ${rates.join(', ')}. For future sessions, run ${command}\n`;
}
