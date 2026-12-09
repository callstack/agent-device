import {
  clearRequestAbortRegistration,
  registerRequestAbort,
} from '@agent-device/host-kit/request';
import { applicationLifecycleExecutionFromRequest } from '../../application-lifecycle-execution.ts';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { expect, test, vi } from 'vitest';
import fs from 'node:fs';

import path from 'node:path';

import { handleSessionCommands } from '../../../__tests__/support/handlers/session-command-harness.ts';
import { expectOkData, makeSessionStore } from './session-test-suite.fixtures.ts';
import { mkdtempForTestSync, createTestHostEnvironment } from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';

vi.mock('../../../core/snapshot-interactor-capture.ts', () => ({
  captureSnapshotWithInteractor: vi.fn(async () => {
    throw new Error('no device runner available in this test');
  }),
}));

test('test --json marks a typed live device claim as infrastructure without retrying', async () => {
  const sessionStore = makeSessionStore();
  const root = mkdtempForTestSync('agent-device-test-suite-live-device-claim-');
  fs.writeFileSync(path.join(root, '01-claim.ad'), 'context platform=macos\nopen "Demo"\n');

  let attempts = 0;
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'test',
      positionals: [root],
      meta: { cwd: root, requestId: 'suite-live-device-claim' },
      flags: { retries: 3 },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: async () => {
      attempts += 1;
      return {
        ok: false,
        error: {
          code: 'DEVICE_IN_USE',
          message: 'macOS device host-macos-local is owned by another session.',
          details: { reason: 'DEVICE_CLAIM_LIVE_OWNER' },
        },
      };
    },
  });

  const json = JSON.parse(JSON.stringify(response)) as DaemonResponse;
  const data = expectOkData(json);
  expect((data.tests as Array<Record<string, unknown>>)[0]).toMatchObject({
    status: 'failed',
    attempts: 1,
    infrastructure: true,
    error: {
      code: 'REPLAY_DIVERGENCE',
      details: { reason: 'DEVICE_CLAIM_LIVE_OWNER' },
    },
  });
  expect(attempts).toBe(1);
  expect(data.executed).toBe(1);
  expect(data.failed).toBe(1);
});

test('test --json retries DEVICE_IN_USE without typed device-claim provenance', async () => {
  const sessionStore = makeSessionStore();
  const root = mkdtempForTestSync('agent-device-test-suite-session-busy-');
  fs.writeFileSync(path.join(root, '01-busy.ad'), 'context platform=macos\nopen "Demo"\n');

  let attempts = 0;
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'test',
      positionals: [root],
      meta: { cwd: root, requestId: 'suite-session-busy' },
      flags: { retries: 3 },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: async () => {
      attempts += 1;
      return {
        ok: false,
        error: {
          code: 'DEVICE_IN_USE',
          message: 'The requested device is busy with another session.',
          retriable: true,
        },
      };
    },
  });

  const json = JSON.parse(JSON.stringify(response)) as DaemonResponse;
  const data = expectOkData(json);
  const result = (data.tests as Array<Record<string, unknown>>)[0];
  expect(result).toMatchObject({
    status: 'failed',
    attempts: 4,
    error: {
      code: 'REPLAY_DIVERGENCE',
      retriable: true,
    },
  });
  expect(result).not.toHaveProperty('infrastructure');
  expect(attempts).toBe(4);
});

test.each([
  { timeoutMs: 5_000, parentBudgetMs: undefined, expectedMs: 5_000 },
  { timeoutMs: 5_000, parentBudgetMs: 8_000, expectedMs: 5_000 },
  { timeoutMs: 5_000, parentBudgetMs: 2_000, expectedMs: 2_000 },
  { timeoutMs: undefined, parentBudgetMs: 2_000, expectedMs: 2_000 },
  { timeoutMs: undefined, parentBudgetMs: undefined, expectedMs: undefined },
])(
  'nested open sees the attempt and parent budgets: $timeoutMs / $parentBudgetMs',
  async ({ timeoutMs, parentBudgetMs, expectedMs }) => {
    const root = mkdtempForTestSync('agent-device-test-attempt-deadline-');
    const script = path.join(root, 'launch.ad');
    fs.writeFileSync(script, 'context platform=ios\nopen "Demo" --launch-url demo://home\n');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const requestId = 'suite-attempt-deadline';
    const parent = registerRequestAbort(requestId, undefined, {
      resultDeadlineMs: parentBudgetMs === undefined ? undefined : now + parentBudgetMs,
    });
    try {
      const deadlines: Array<number | undefined> = [];
      const logPath = path.join(root, 'daemon.log');
      const response = await handleSessionCommands({
        host: createTestHostEnvironment(),
        createCommandSurface: fakeCreateCommandSurface,
        platformServices: daemonPlatformServicesFixture(),
        req: {
          token: 't',
          session: 'default',
          command: 'test',
          positionals: [script],
          flags: { timeoutMs },
          meta: { cwd: root, requestId },
        },
        sessionName: 'default',
        logPath,
        sessionStore: makeSessionStore(),
        invoke: async (req) => {
          expect(req.command).toBe('open');
          expect(req.runtime).toMatchObject({ launchUrl: 'demo://home' });
          deadlines.push(
            applicationLifecycleExecutionFromRequest(req, logPath).requestDeadlineAtMs,
          );
          return { ok: true, data: {} };
        },
      });
      expect(expectOkData(response).passed, JSON.stringify(expectOkData(response).tests)).toBe(1);
      expect(deadlines).toEqual([expectedMs === undefined ? undefined : now + expectedMs]);
    } finally {
      clearRequestAbortRegistration(parent);
      clock.mockRestore();
    }
  },
);
