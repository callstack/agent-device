import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createDurableResourceEnvelope } from '@agent-device/capture-kit';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import {
  countDiagnosticEventsByPhase,
  flushDiagnosticsToSessionFile,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import { mkdtempForTestSync } from '../../tmp-dir.fixtures.ts';
import {
  makeDurableCaptureContext,
  testCaptureResource,
  testCaptureStore,
} from './durable-capture-resource.fixtures.ts';

const BLOCKING_SESSION = 'legacy-run-7';
const UNREADABLE_PHASE = 'app_log_start_preflight_record_unreattachable';

test('a nonterminal capture blocks a replacement for the same device in another session', () => {
  const context = makeDurableCaptureContext();
  testCaptureStore.write(
    context.resourcePath,
    createDurableResourceEnvelope({
      resourceKind: 'app-log',
      sessionId: context.sessionName,
      device: { id: context.device.id, family: 'android', kind: 'emulator' },
      owner: context.owner,
      fence: context.fence,
      lifecycle: 'open',
      descriptor: { version: 1, body: { pid: 123 } },
    }),
  );
  const replacementPath = testCaptureStore.resolvePath(
    context.sessionStore.resolveSessionDir('replacement'),
  );

  expect(() =>
    testCaptureResource.createNextFence({
      admissionLedger: context.admissionLedger,
      resourcePath: replacementPath,
      device: context.device,
    }),
  ).toThrow(/terminal state/);
});

test('an unreadable record refusal names the session directory and file that block the start', () => {
  const context = makeDurableCaptureContext();
  const blockingPath = writeUnreadableRecord(context.sessionStore.sessionsDir, BLOCKING_SESSION);
  const replacementPath = testCaptureStore.resolvePath(
    context.sessionStore.resolveSessionDir('replacement'),
  );

  let refusal: unknown;
  try {
    testCaptureResource.createNextFence({
      admissionLedger: context.admissionLedger,
      resourcePath: replacementPath,
      device: context.device,
    });
    throw new Error('expected the unreadable record to refuse the start');
  } catch (error) {
    refusal = error;
  }

  const normalized = normalizeError(refusal);
  expect(normalized).toMatchObject({
    code: 'COMMAND_FAILED',
    details: {
      reason: 'descriptor-invalid',
      sessionDirectory: BLOCKING_SESSION,
      fileName: 'test-capture.resource.json',
    },
    retriable: false,
  });
  expect(normalized.hint).toContain(`"${BLOCKING_SESSION}"`);
  expect(normalized.hint).toContain('test-capture.resource.json');
  // The refusal is unchanged in kind, and the blocking record is still there as evidence.
  expect(normalized.message).toContain('unreattachable');
  expect(fs.readFileSync(blockingPath, 'utf8')).toBe('{');
});

test('the refusal names the blocking record in the request diagnostics without its path', async () => {
  const context = makeDurableCaptureContext();
  const blockingPath = writeUnreadableRecord(context.sessionStore.sessionsDir, BLOCKING_SESSION);
  const replacementPath = testCaptureStore.resolvePath(
    context.sessionStore.resolveSessionDir('replacement'),
  );
  const logPath = path.join(mkdtempForTestSync('start-preflight-diag-'), 'request.ndjson');

  const emitted = await withDiagnosticsScope(
    { session: 'requesting', requestId: 'req-1', logPath, debug: true },
    () => {
      try {
        testCaptureResource.createNextFence({
          admissionLedger: context.admissionLedger,
          resourcePath: replacementPath,
          device: context.device,
        });
      } catch (error) {
        expect(error).toBeInstanceOf(AppError);
      }
      flushDiagnosticsToSessionFile({ force: true });
      return countDiagnosticEventsByPhase([UNREADABLE_PHASE]);
    },
  );
  expect(emitted).toBe(1);

  const events = fs
    .readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { phase: string; data?: Record<string, unknown> });
  const diagnostic = events.find((event) => event.phase === UNREADABLE_PHASE);
  expect(diagnostic?.data).toEqual({
    sessionDirectory: BLOCKING_SESSION,
    fileName: 'test-capture.resource.json',
    reason: 'descriptor-invalid',
  });
  // A remote caller can fetch this record, so nothing on it may name a host path.
  expect(JSON.stringify(diagnostic)).not.toContain(context.sessionStore.sessionsDir);
  expect(JSON.stringify(diagnostic)).not.toContain(path.dirname(blockingPath));
});

function writeUnreadableRecord(sessionsDir: string, sessionDirectory: string): string {
  const resourcePath = testCaptureStore.resolvePath(path.join(sessionsDir, sessionDirectory));
  fs.mkdirSync(path.dirname(resourcePath), { recursive: true });
  fs.writeFileSync(resourcePath, '{');
  return resourcePath;
}
