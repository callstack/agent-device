import fs from 'node:fs';
import path from 'node:path';
import { publishFileSync } from '@agent-device/host-kit/file';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { asCloudRecord } from '../cloud-response.ts';
import {
  matchesHostedCloudAccount,
  resolveHostedCloudAccess,
  type HostedCloudAccess,
} from './cloud-access.ts';
import { postCloudReadinessReceipt } from './cloud-session-api.ts';
import { readCloudCredentialJson } from './cloud-connection-record.ts';

/**
 * One readiness observation the hosted broker has not acknowledged. It outlives the connection
 * record, so a failed delivery before `disconnect` keeps it until the broker answers for good.
 */
export type SavedReadinessReceipt = {
  origin: string;
  id: string;
  key: string;
  elapsedMs: number | null;
  accountBinding: string;
};

const SESSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function receiptDir(stateDir: string): string {
  return path.join(stateDir, 'cloud-connections', 'receipts');
}

export function saveReadinessReceipt(stateDir: string, receipt: SavedReadinessReceipt): void {
  if (!SESSION_ID.test(receipt.id)) return;
  fs.mkdirSync(receiptDir(stateDir), { recursive: true, mode: 0o700 });
  publishFileSync({
    destination: path.join(receiptDir(stateDir), `${receipt.id}.json`),
    contents: JSON.stringify(receipt),
    mode: 0o600,
  });
}

function readReceipts(stateDir: string, id?: string): SavedReadinessReceipt[] {
  let names: string[];
  try {
    names = fs.readdirSync(receiptDir(stateDir));
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith('.json') && (id === undefined || name === `${id}.json`))
    .flatMap((name) => {
      try {
        const value = asCloudRecord(readCloudCredentialJson(path.join(receiptDir(stateDir), name)));
        return isSavedReceipt(value) && `${value.id}.json` === name ? [value] : [];
      } catch {
        return [];
      }
    });
}

function isSavedReceipt(
  value: Record<string, unknown> | undefined,
): value is SavedReadinessReceipt {
  return (
    typeof value?.origin === 'string' &&
    typeof value.id === 'string' &&
    SESSION_ID.test(value.id) &&
    typeof value.key === 'string' &&
    typeof value.accountBinding === 'string' &&
    (value.elapsedMs === null ||
      (Number.isSafeInteger(value.elapsedMs) && (value.elapsedMs as number) >= 0))
  );
}

/**
 * Sends saved receipts, each once within a short cap. An accepted or definitively rejected receipt
 * is removed; any other answer keeps it for later activity. It never changes a command outcome.
 */
export async function deliverReadinessReceipts(options: {
  stateDir: string;
  host: HostEnvironment;
  id?: string;
  access?: HostedCloudAccess;
}): Promise<void> {
  for (const receipt of readReceipts(options.stateDir, options.id)) {
    try {
      const access =
        options.access?.cloudBaseUrl === receipt.origin
          ? options.access
          : await resolveHostedCloudAccess({
              env: options.host.env,
              stateDir: options.stateDir,
              interactive: false,
              savedOrigin: receipt.origin,
            });
      if (!matchesHostedCloudAccount(access, receipt.accountBinding)) continue;
      const outcome = await postCloudReadinessReceipt(
        access,
        receipt.id,
        receipt.key,
        receipt.elapsedMs,
      );
      if (outcome !== 'unconfirmed') {
        fs.rmSync(path.join(receiptDir(options.stateDir), `${receipt.id}.json`), { force: true });
      }
    } catch {
      // Receipt loss never changes device success.
    }
  }
}
