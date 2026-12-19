import assert from 'node:assert/strict';

export async function rejectionOf(run: Promise<unknown>) {
  let thrown: unknown;
  try {
    await run;
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof Error, 'expected the call to reject with an Error');
  return thrown as Error & { details?: Record<string, unknown> };
}
