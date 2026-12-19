import assert from 'node:assert/strict';

/** A rejection judged by its shape: the Error message and the optional details record. */
export type RejectionShape = { message: string; details?: Record<string, unknown> };

export async function rejectionOf(run: Promise<unknown>): Promise<RejectionShape> {
  let thrown: unknown;
  try {
    await run;
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof Error, 'expected the call to reject with an Error');
  return thrown as RejectionShape;
}
