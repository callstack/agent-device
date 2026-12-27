import { expect, test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { interactionCommandMetadata } from './metadata.ts';

const EXAMPLE_INPUT = {
  scroll: { direction: 'down' },
  swipe: { from: { x: 1, y: 1 }, to: { x: 1, y: 9 } },
} as const;

// `fill <target> ""` is the clear-field primitive (#2063): before it existed, emptying an input
// was not expressible at all — `fill` refused the empty string and `keyboard` had no delete verb.
// The empty string therefore has to survive input validation, while a MISSING text argument must
// still be refused: otherwise a forgotten argument silently erases the field.
const fillMetadata = interactionCommandMetadata.find((metadata) => metadata.name === 'fill');

test('fill accepts an empty text as the clear request', () => {
  if (!fillMetadata) throw new Error('expected fill metadata');
  const input = fillMetadata.readInput({
    ref: '@e57',
    text: '',
  }) as { text: unknown };

  expect(input.text).toBe('');
});

test('fill still refuses a missing text', () => {
  if (!fillMetadata) throw new Error('expected fill metadata');
  try {
    fillMetadata.readInput({ ref: '@e57' });
    expect.unreachable('fill should refuse input without text');
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('INVALID_ARGS');
    expect((error as AppError).message).toMatch(/text to be set/);
  }
});

test('fill refuses a non-string text', () => {
  if (!fillMetadata) throw new Error('expected fill metadata');
  try {
    fillMetadata.readInput({ ref: '@e57', text: 42 });
    expect.unreachable('fill should refuse a non-string text');
  } catch (error) {
    expect((error as AppError).code).toBe('INVALID_ARGS');
  }
});

// The audience narrows the model-facing tool schemas only: the CLI and the Node client read the
// same schema, and that is where a caller that polls the screen states the opt-out.
test.for(['scroll', 'swipe'] as const)(
  '%s offers the stabilization opt-out to the Node client and declares it operator-owned',
  (name) => {
    const metadata = interactionCommandMetadata.find((entry) => entry.name === name);
    if (!metadata) throw new Error(`expected ${name} metadata`);

    expect(metadata.inputSchema.properties?.postGestureStabilization?.type).toBe('boolean');
    expect(metadata.inputAudience.postGestureStabilization?.kind).toBe('operator');
    expect(
      metadata.readInput({ ...EXAMPLE_INPUT[name], postGestureStabilization: false }),
    ).toMatchObject({
      postGestureStabilization: false,
    });
  },
);

test('gesture keeps the stabilization opt-out for a swipe and drops it for any other kind', () => {
  const gesture = interactionCommandMetadata.find((entry) => entry.name === 'gesture');
  if (!gesture) throw new Error('expected gesture metadata');

  expect(gesture.inputAudience.postGestureStabilization?.kind).toBe('operator');
  expect(
    gesture.readInput({ kind: 'swipe', preset: 'left', postGestureStabilization: false }),
  ).toMatchObject({ kind: 'swipe', postGestureStabilization: false });
  expect(
    gesture.readInput({
      kind: 'pan',
      origin: { x: 1, y: 1 },
      delta: { x: 1, y: 9 },
      postGestureStabilization: false,
    }),
  ).not.toHaveProperty('postGestureStabilization');
});

test('type keeps refusing an empty text: appending nothing is not a clear', () => {
  const typeMetadata = interactionCommandMetadata.find((metadata) => metadata.name === 'type');
  if (!typeMetadata) throw new Error('expected type metadata');
  try {
    typeMetadata.readInput({ text: '' });
    expect.unreachable('type should refuse an empty text');
  } catch (error) {
    expect((error as AppError).code).toBe('INVALID_ARGS');
  }
});

// A dp request sends lengths in dp, which may carry a fraction; the daemon's coordinate boundary
// rounds them to whole pixels, and refuses a fraction in the native unit. Client preparation,
// batch steps included, must therefore let the fraction through.
test.each([
  { command: 'scroll', input: { direction: 'down', pixels: 12.5 }, field: 'pixels' },
  { command: 'press', input: { x: 10, y: 20, jitterPx: 2.5 }, field: 'jitterPx' },
  {
    command: 'gesture',
    input: { kind: 'fling', direction: 'up', origin: { x: 10, y: 20 }, distance: 12.5 },
    field: 'distance',
  },
])(
  '$command keeps a fractional $field for the coordinate boundary',
  ({ command, input, field }) => {
    const metadata = interactionCommandMetadata.find((entry) => entry.name === command);
    if (!metadata) throw new Error(`expected ${command} metadata`);

    expect(metadata.readInput(input)).toHaveProperty(field, input[field as keyof typeof input]);
  },
);

test('find accepts zero depth and rejects negative depth', () => {
  const find = interactionCommandMetadata.find((entry) => entry.name === 'find');
  if (!find) throw new Error('expected find metadata');
  const input = { query: 'Email' };
  expect(find.readInput({ ...input, depth: 0 })).toMatchObject({ depth: 0 });
  expect(() => find.readInput({ ...input, depth: -1 })).toThrow(
    expect.objectContaining({
      code: 'INVALID_ARGS',
      message: expect.stringContaining('depth'),
    }),
  );
  expect(find.inputSchema.properties?.depth).toMatchObject({ minimum: 0 });
});
