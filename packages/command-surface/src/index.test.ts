import fs from 'node:fs';
import path from 'node:path';
import { expect, expectTypeOf, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { prepareDaemonCommandRequest, type DaemonCommandName } from './index.ts';
import type { BatchCommandName } from './batch/projection.ts';
import type { CommandInput } from './cli-grammar/types.ts';

const host = { env: {}, cwd: '/workspace' };

test('projection preserves declared command names and rejects an unknown writer', async () => {
  expect(await prepareDaemonCommandRequest('snapshot', {}, host)).toMatchObject({
    command: 'snapshot',
  });

  // @ts-expect-error A misspelled command is outside the literal writer keys.
  await expect(prepareDaemonCommandRequest('snaphot', {}, host)).rejects.toThrow(
    'Missing daemon writer for command: snaphot',
  );

  // @ts-expect-error Metro has a client-owned path, not a daemon writer.
  await expect(prepareDaemonCommandRequest('metro', {}, host)).rejects.toThrow(
    'Missing daemon writer for command: metro',
  );
});

test('projection rejects an invalid shared client option', async () => {
  // @ts-expect-error The shared client direction field is a string.
  await expect(prepareDaemonCommandRequest('scroll', { direction: 3 }, host)).rejects.toThrow(
    'scroll requires direction',
  );
});

test('every structured batch command has a daemon writer', () => {
  expectTypeOf<BatchCommandName>().toExtend<DaemonCommandName>();
});

test('remote batch test step checks source count before reading files', async () => {
  const root = mkdtempForTestSync('agent-device-batch-source-count-');
  for (let index = 0; index < 257; index += 1) {
    fs.writeFileSync(path.join(root, `${index}.ad`), '');
  }
  const read = vi.spyOn(fs, 'readFileSync');
  try {
    await expect(
      prepareDaemonCommandRequest(
        'batch',
        { steps: [{ command: 'test', input: { paths: ['.'] } }] } as unknown as CommandInput,
        { env: {}, cwd: root },
        { remoteSourceLimits: true },
      ),
    ).rejects.toMatchObject({
      code: 'INVALID_ARGS',
      message: expect.stringContaining('Batch step 1 test input is invalid:'),
      details: {
        limitCount: 256,
        totalCount: 257,
        hint: expect.stringContaining('Split the suite'),
      },
      cause: expect.objectContaining({
        details: expect.objectContaining({ limitCount: 256, totalCount: 257 }),
      }),
    });
    expect(
      read.mock.calls.filter(([file]) => typeof file === 'string' && file.startsWith(root)),
    ).toEqual([]);
  } finally {
    read.mockRestore();
  }
});
