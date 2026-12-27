import assert from 'node:assert/strict';
import { test } from 'vitest';
import type {
  CommandRequestResult,
  LogsClearResult,
  LogsMarkResult,
  LogsOptions,
  LogsReadResult,
  LogsStartResult,
} from '@agent-device/contracts/client';
import type {
  AppLogEntry,
  AppLogEntryLevel,
  AppLogState,
} from '@agent-device/contracts/observability';
import { createClientTransport } from '@agent-device/test-kit';
import { createAgentDeviceClient } from './index.ts';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

test('observability.logs narrows typed results for read, start, clear, and mark while keeping the fallback overload', async () => {
  const setup = createClientTransport(async (req) => {
    if (req.command !== 'logs') throw new Error(`Unexpected command: ${req.command}`);
    const action = req.positionals?.[0];
    if (action === 'start') {
      return { ok: true, data: { path: '/tmp/app.log', started: true, cursor: 'a1b2c3d4e5f6-0' } };
    }
    if (action === 'clear') {
      return {
        ok: true,
        data: {
          path: '/tmp/app.log',
          cleared: true,
          removedRotatedFiles: 1,
          restarted: true,
          cursor: 'b5aba40e8912-0',
        },
      };
    }
    if (action === 'mark') {
      return { ok: true, data: { path: '/tmp/app.log', marked: true, cursor: 'b5aba40e8912-42' } };
    }
    if (action === 'read') {
      return {
        ok: true,
        data: {
          path: '/tmp/app.log',
          active: true,
          state: 'active',
          backend: 'ios-simulator',
          cursor: 'b5aba40e8912-42',
          limit: 25,
          entries: [
            {
              kind: 'log',
              raw: '2026-12-11 13:02:47.920 E  Demo[123:ab] [com.example:ui] failed',
              timestamp: '2026-12-11 13:02:47.920',
              level: 'error',
              nativeLevel: 'E',
              process: 'Demo',
              pid: 123,
              source: 'com.example:ui',
              message: 'failed',
            },
          ],
          nextCursor: 'b5aba40e8912-106',
          endCursor: 'b5aba40e8912-106',
        },
      };
    }
    return { ok: true, data: { path: '/tmp/app.log', active: true } };
  });
  const client = createAgentDeviceClient(setup.config, { transport: setup.transport });

  const started = await client.observability.logs({ action: 'start' });
  const cleared = await client.observability.logs({ action: 'clear', restart: true });
  const marked = await client.observability.logs({ action: 'mark', message: 'before submit' });
  const page = await client.observability.logs({
    action: 'read',
    limit: 25,
    cursor: marked.cursor,
  });
  const dynamicOptions: LogsOptions = { action: 'path' };
  const pathResult = await client.observability.logs(dynamicOptions);
  const defaultResult = await client.observability.logs();

  const startType: Equal<typeof started, LogsStartResult> = true;
  const clearType: Equal<typeof cleared, LogsClearResult> = true;
  const markType: Equal<typeof marked, LogsMarkResult> = true;
  const readType: Equal<typeof page, LogsReadResult> = true;
  const entryType: Equal<(typeof page.entries)[number], AppLogEntry> = true;
  const levelType: Equal<
    NonNullable<(typeof page.entries)[number]['level']>,
    AppLogEntryLevel
  > = true;
  const stateType: Equal<typeof page.state, AppLogState> = true;
  const fallbackType: Equal<typeof pathResult, CommandRequestResult> = true;
  const defaultType: Equal<typeof defaultResult, CommandRequestResult> = true;

  assert.equal(
    startType &&
      clearType &&
      markType &&
      readType &&
      entryType &&
      levelType &&
      stateType &&
      fallbackType &&
      defaultType,
    true,
  );
  assert.equal(started.cursor, 'a1b2c3d4e5f6-0');
  assert.equal(cleared.cursor, 'b5aba40e8912-0');
  assert.equal(marked.cursor, 'b5aba40e8912-42');
  assert.equal(page.entries[0]?.level, 'error');
  assert.equal(page.nextCursor, 'b5aba40e8912-106');
  assert.equal(page.endCursor, 'b5aba40e8912-106');
  assert.deepEqual(setup.calls[0]?.positionals, ['start']);
  assert.deepEqual(setup.calls[1]?.positionals, ['clear']);
  assert.equal(setup.calls[1]?.flags?.restart, true);
  assert.deepEqual(setup.calls[2]?.positionals, ['mark', 'before submit']);
  assert.deepEqual(setup.calls[3]?.positionals, ['read', '25', 'b5aba40e8912-42']);
});
