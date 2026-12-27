// Kept apart from remote-connection.fixtures.ts: importing the error normalizer there would put every
// test that uses those fixtures into the kernel-errors mutation scope.
import assert from 'node:assert/strict';
import { formatHumanError } from '@agent-device/command-output';
import { normalizeError, type AppError } from '@agent-device/kernel/errors';

const RECORD_CHANGED_RETRY =
  'Retry with --state-dir set to the state directory of the original command or its profile, and drop or replace the obsolete --remote-config.';

/**
 * A `connection_record_changed` refusal reaches the caller with its whole retry advice, in JSON
 * (normalized) and in terminal text, and with the state directory unchanged in JSON details.
 */
export function assertRecordChangedReachesCaller(error: AppError, stateDir: string): void {
  assert.equal(error.details?.reason, 'connection_record_changed');
  const json = normalizeError(error);
  assert.equal(json.hint, RECORD_CHANGED_RETRY);
  assert.equal(json.details?.stateDir, stateDir);
  const text = formatHumanError(error);
  assert.ok(
    `${text.summary}\n${text.body.join('\n')}`.includes(RECORD_CHANGED_RETRY),
    text.summary,
  );
}
