import { AppError } from '@agent-device/kernel/errors';
import { isCanonicalPackageName } from '@agent-device/contracts/hosted-attachment';
import {
  containsCloudCredential,
  readCloudServerText,
  recordCloudServerProse,
  withholdRevealingProse,
} from '../cloud-response.ts';
import { CLOUD_SESSION_API_REASONS } from './cloud-session-api-reasons.ts';

const UPGRADE_COMMAND = 'npm install -g agent-device@latest';
const DEFAULT_UPGRADE_HINT = 'Upgrade agent-device to the latest version.';

/** Whether a refusal body is the cloud's answer that this client is too old for the request. */
export function isClientUpgradeRequired(body: Record<string, unknown> | undefined): boolean {
  return body?.error === CLOUD_SESSION_API_REASONS.clientUpgradeRequired.reason;
}

/**
 * The cloud refused the request until agent-device is upgraded. The hint shows the server's own
 * explanation and the upgrade command. A version in that text is shown, never parsed. Server text
 * that repeats one of `credentials` is withheld, and a package name that holds one is dropped.
 */
export function clientUpgradeRequired(
  status: number,
  body: Record<string, unknown> | undefined,
  credentials: readonly string[],
): AppError {
  const requiredPackage =
    isCanonicalPackageName(body?.requiredPackage) &&
    !containsCloudCredential(body.requiredPackage, credentials)
      ? body.requiredPackage
      : undefined;
  const details = {
    status,
    reason: CLOUD_SESSION_API_REASONS.clientUpgradeRequired.reason,
    ...(requiredPackage ? { requiredPackage } : {}),
  };
  const message = 'The cloud service requires a newer agent-device.';
  const plain = new AppError('COMMAND_FAILED', message, {
    ...details,
    hint: `${DEFAULT_UPGRADE_HINT} Run ${UPGRADE_COMMAND}.`,
  });
  const explanation = readCloudServerText(body?.message);
  if (!explanation) return plain;
  const error = new AppError('COMMAND_FAILED', message, {
    ...details,
    hint: `${explanation} Run ${UPGRADE_COMMAND}.`,
  });
  return withholdRevealingProse(recordCloudServerProse(error, [body?.message], plain), credentials);
}
