import { expect, test } from 'vitest';
import type { BatchRunResult } from '@agent-device/command-registry/batch';
import { batchCliOutputFormatters } from './output.ts';

test('batch prints the warnings of a step under that step', () => {
  const step = { command: 'press', ok: true, durationMs: 5 } as const;
  const result = {
    executed: 2,
    total: 2,
    totalDurationMs: 10,
    results: [
      { ...step, step: 1, data: { message: 'Tapped (1, 2)', warnings: ['The app was stopped.'] } },
      { ...step, step: 2, data: { message: 'Tapped (3, 4)' } },
    ],
  } satisfies BatchRunResult;

  expect(
    batchCliOutputFormatters.batch({ result, input: {}, env: {}, stderrIsTTY: false }).text,
  ).toBe(
    [
      'Batch completed: 2/2 steps in 10ms',
      '1. OK Tapped (1, 2) (5ms)',
      'Warning: The app was stopped.',
      '2. OK Tapped (3, 4) (5ms)',
    ].join('\n'),
  );
});
