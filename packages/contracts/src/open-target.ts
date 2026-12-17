import type { ReasonTable } from '@agent-device/kernel/errors';

/** Why `open` or `close` refuses a target an app device does not hold (ADR 0035). */
export const APP_DEVICE_REASONS = {
  // This session drives one macOS app as its own device, so it cannot open or close another app or
  // open a surface other than `app`. Open another app in a separate `--session`. A whole-Mac surface
  // such as `--surface desktop` opens only after the sessions holding app devices on that Mac end.
  scope: { reason: 'app-device-scope', commands: ['close'] },
} as const satisfies ReasonTable<'open'>;

export function isDeepLinkTarget(input: string): boolean {
  const value = input.trim();
  if (!value) return false;
  if (/\s/.test(value)) return false;
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):(.+)$/.exec(value);
  if (!match) return false;
  const scheme = match[1]?.toLowerCase();
  const rest = match[2] ?? '';
  if (
    scheme === 'http' ||
    scheme === 'https' ||
    scheme === 'ws' ||
    scheme === 'wss' ||
    scheme === 'ftp' ||
    scheme === 'ftps'
  ) {
    return rest.startsWith('//');
  }
  return true;
}

export function localhostUrlPort(target?: string): number | undefined {
  const url = target ? URL.parse(target) : null;
  if (
    !url?.port ||
    !['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname.toLowerCase())
  )
    return undefined;
  return Number(url.port);
}

export function isWebUrl(input: string): boolean {
  const scheme = input.trim().split(':')[0]?.toLowerCase();
  return scheme === 'http' || scheme === 'https';
}

export const IOS_SAFARI_BUNDLE_ID = 'com.apple.mobilesafari';

export function resolveIosDeviceDeepLinkBundleId(
  appBundleId: string | undefined,
  url: string,
): string | undefined {
  const bundleId = appBundleId?.trim();
  if (bundleId) return bundleId;
  if (isWebUrl(url)) return IOS_SAFARI_BUNDLE_ID;
  return undefined;
}
