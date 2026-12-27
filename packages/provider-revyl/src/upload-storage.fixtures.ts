import http from 'node:http';
import https from 'node:https';
import { vi } from 'vitest';
import * as storageAdmission from '@agent-device/provision-kit/install-source-network';

/** Admits any storage host and sends its HTTPS uploads to a plain-HTTP fixture origin. */
export function routeStorageTo(origin: string): void {
  vi.spyOn(storageAdmission, 'approveDownloadSourceUrl').mockResolvedValue({
    address: '203.0.113.1',
    family: 4,
  });
  vi.spyOn(https, 'request').mockImplementation(((
    url: URL,
    options: http.RequestOptions,
    callback: (response: http.IncomingMessage) => void,
  ) =>
    http.request(
      new URL(url.pathname, origin),
      { method: options.method, headers: options.headers, signal: options.signal },
      callback,
    )) as typeof https.request);
}
