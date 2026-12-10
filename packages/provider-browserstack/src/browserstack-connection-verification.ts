import type { EnvMap } from '@agent-device/kernel/source-value';
import path from 'node:path';
import { AppError } from '@agent-device/kernel/errors';
import type {
  ProviderConnectionResource,
  ProviderConnectionVerification,
} from '@agent-device/contracts/remote';

const BROWSERSTACK_DEVICES_ENDPOINT =
  'https://api-cloud.browserstack.com/app-automate/devices.json';
const BROWSERSTACK_APPS_ENDPOINT =
  'https://api-cloud.browserstack.com/app-automate/recent_apps?limit=100';

/** Credentials plus the exact device, OS, and app a hosted Appium hub session is created with. */
export type BrowserStackConnectionVerificationOptions = {
  username: string;
  accessKey: string;
  platform: 'android' | 'ios';
  deviceName: string;
  osVersion: string;
  app: string;
  devicesEndpoint?: string | URL;
  appsEndpoint?: string | URL;
};

export type BrowserStackConnectionVerification = ProviderConnectionVerification & {
  provider: 'browserstack';
  service: 'BrowserStack';
  project?: never;
};

/** The host facts a connection check sends with every credentialed request. */
type ProviderRequestClient = { clientVersion: string; env: Readonly<EnvMap> };

export async function verifyBrowserStackConnection(
  options: BrowserStackConnectionVerificationOptions,
  client: ProviderRequestClient,
): Promise<BrowserStackConnectionVerification> {
  const { parseBrowserStackAppReference } = await import('./browserstack.ts');
  const { sameOsVersion } = await import('@agent-device/provider-webdriver/plugin');
  const providerApp = parseBrowserStackAppReference(options.app) ?? options.app;
  const auth = { username: options.username, accessKey: options.accessKey };
  const devices = await fetchBrowserStackJson(
    options.devicesEndpoint ?? BROWSERSTACK_DEVICES_ENDPOINT,
    auth,
    client,
  );
  const matchedDevice = readBrowserStackDevices(devices).find(
    (device) =>
      device.device === options.deviceName &&
      device.os.toLowerCase() === options.platform &&
      sameOsVersion(device.osVersion, options.osVersion),
  );
  if (!matchedDevice) {
    throw new AppError(
      'INVALID_ARGS',
      `BrowserStack device "${options.deviceName}" with ${options.platform} ${options.osVersion} is not available.`,
      {
        hint: 'Choose an exact device and OS version from the BrowserStack App Automate device list.',
      },
    );
  }

  const app = await verifyBrowserStackApp(providerApp, options, auth, client);
  return {
    provider: 'browserstack',
    service: 'BrowserStack',
    verificationMessage:
      app.status === 'verified'
        ? 'Credentials, device, and uploaded app verified.'
        : 'Credentials and device access verified; app availability is checked when the session is created.',
    device: {
      status: 'verified',
      name: matchedDevice.device,
      platform: options.platform,
      osVersion: matchedDevice.osVersion,
    },
    app,
  };
}

async function verifyBrowserStackApp(
  app: string,
  options: BrowserStackConnectionVerificationOptions,
  auth: { username: string; accessKey: string },
  client: ProviderRequestClient,
): Promise<ProviderConnectionResource> {
  const { isBrowserStackAppReference } = await import('./providers.ts');
  if (isBrowserStackAppReference(app)) {
    const apps = await fetchBrowserStackJson(
      options.appsEndpoint ?? BROWSERSTACK_APPS_ENDPOINT,
      auth,
      client,
    );
    const matched = readBrowserStackApps(apps).find((entry) => entry.reference === app);
    if (!matched) {
      return {
        status: 'configured',
        reference: app,
        message:
          'App reference was not found in the 100 most recent uploads; BrowserStack validates it when creating the session.',
      };
    }
    return { status: 'verified', ...matched };
  }
  if (/^https?:\/\//i.test(app)) {
    return {
      status: 'configured',
      reference: app,
      message: 'Public app URL configured; BrowserStack validates it when creating the session.',
    };
  }
  return {
    status: 'configured',
    name: path.basename(app),
    reference: app,
    message: 'Local app artifact is ready and will be uploaded when creating the session.',
  };
}

async function fetchBrowserStackJson(
  endpoint: string | URL,
  auth: { username: string; accessKey: string },
  client: ProviderRequestClient,
): Promise<unknown> {
  const { fetchProviderVerificationJson } = await import('@agent-device/provider-webdriver/plugin');
  return await fetchProviderVerificationJson(endpoint, {
    ...client,
    auth,
    hints: {
      service: 'BrowserStack',
      unauthorizedHint: 'Check BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY.',
      networkHint: 'Check network access to api-cloud.browserstack.com and retry connect.',
    },
  });
}

function readBrowserStackDevices(
  value: unknown,
): Array<{ device: string; os: string; osVersion: string }> {
  if (!Array.isArray(value)) {
    throw new AppError(
      'COMMAND_FAILED',
      'BrowserStack device verification response was not a list.',
    );
  }
  return value.flatMap((entry) => {
    const record = asRecord(entry);
    const osVersion = record?.os_version;
    return record &&
      typeof record.device === 'string' &&
      typeof record.os === 'string' &&
      (typeof osVersion === 'string' || typeof osVersion === 'number')
      ? [{ device: record.device, os: record.os, osVersion: String(osVersion) }]
      : [];
  });
}

function readBrowserStackApps(
  value: unknown,
): Array<{ name?: string; reference: string; version?: string }> {
  const record = asRecord(value);
  if (record && Object.keys(record).length === 0) return [];
  if (!Array.isArray(value)) {
    throw new AppError('COMMAND_FAILED', 'BrowserStack app verification response was not a list.');
  }
  return value.flatMap((entry) => {
    const record = asRecord(entry);
    if (!record || typeof record.app_url !== 'string') return [];
    return [
      {
        reference: record.app_url,
        ...(typeof record.app_name === 'string' ? { name: record.app_name } : {}),
        ...(typeof record.app_version === 'string' ? { version: record.app_version } : {}),
      },
    ];
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
